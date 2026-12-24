/** Browser-safe request, result, and lifecycle vocabulary for the Session Remote service. */

import type {} from '@deepseek-ai/dsh-agent/types'
import type { SessionListMetadata } from '@deepseek-ai/dsh-session-query/types'
import type { NativeFileApplication } from '@deepseek-ai/dsh-native-command/types'
import type {
  FileAttachmentRef, ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId, MessageId } from '@deepseek-ai/dsh-llm/types'
import type { LlmModelBadge, MessageAuthority, ModelModality, ParticipantTag, TextBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionSeq, SessionSeqCursor } from '@deepseek-ai/dsh-session/types'
import type {
  SessionProjectionMap, SessionProjectionSummaryExcluded, SessionProjectionSummaryValues,
} from '@deepseek-ai/dsh-session-projection/types'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SessionRepairAction, SessionVerifyIssue } from './verify-types.ts'

export type { SessionListMetadata } from '@deepseek-ai/dsh-session-query/types'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    /** Host state persisted for cold Session list summaries. */
    sessionListMetadata: SessionListMetadata
    /** Host state for the boot-constant image-limit view. */
    imageLimits: null
    /** Durable model selection already used by a request and still pending for a later request. */
    modelSelection: ModelSelectionProjectionState
    /**
     * Durable execution-latch facts folded from the Session's own log: the open
     * turn, its terminal, the last attributed participant action, and pending
     * approval asks. Live facts (descendants, questions, agent status) are
     * added by `session.executionState`; this unit keeps the durable half cheap
     * to read on every latch query.
     */
    executionState: ExecutionStateProjectionState
  }
  interface SessionProjectionMap {
    /** Eligible latest failed turn/end for an empty prompt, or null. */
    conversationContinuation: SessionSeq | null
    /**
     * Image-intake limits enforced by the Session prompt endpoint. Boot
     * constant, excluded from Session summary payloads: every Session shares
     * it, so a list row would repeat one host-wide fact.
     */
    imageLimits: SessionProjectionSummaryExcluded<ImageAttachmentLimits>
  }
}

/**
 * Summary wire values a Session-list row carries. A `sequenced` block carries
 * every summary key computed at its `asOfSeq`; a `cached` block carries the
 * values the persisted cache holds and may omit keys or trail the Session.
 * The block omits the keys whose unit declares `summary: false`. `kind` and `asOfSeq` are independent facts: `kind` says
 * which sequence space `asOfSeq` belongs to, and therefore how a client may
 * merge the block; `asOfSeq` is the producer's watermark in that space.
 */
export interface SessionProjectionHints {
  /**
   * `sequenced`: the Host's live registry produced the block for an attached
   * Session, so `asOfSeq` is comparable with baselines and frames of the same
   * connection. `cached`: a header-only listing viewed the block from the
   * persisted projection cache, so `asOfSeq` is the stored record's own
   * watermark and must not be compared with the connected Session's values.
   */
  readonly kind: 'cached' | 'sequenced'
  /** Watermark of the block in the sequence space named by `kind`. */
  readonly asOfSeq: number
  /** Provider-validated summary values present in the block; omitted keys remain unknown. */
  readonly values: Partial<SessionProjectionSummaryValues>
}

/** Complete projection values at an exact Session event cursor. */
export interface SessionProjectionBaseline {
  readonly asOfSeq: number
  /** Provider-validated values; omitted keys are absent capabilities at this cut. */
  readonly values: SessionProjectionValues
}

/** Typed known projections plus JSON-safe values contributed outside this compilation face. */
export type SessionProjectionValues = Partial<SessionProjectionMap>
  & Readonly<Record<string, SessionProjectionValue>>

/**
 * Browser-submitted prompt content; the Host promotes image bytes to durable
 * references. File parts carry the opaque receipt returned by a preceding
 * upload on the same Session, and the receipt of an image upload enters the
 * message as that image. The `image-ref` and `file-ref` arms cite attachments
 * already referenced by the target Session's log (the composer's restored
 * drafts); the Host authorizes both against that log and never re-reads or
 * re-copies their bytes through an upload.
 */
export type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
  | { readonly type: 'file'; readonly receiptId: Branded<'file-upload-receipt-id'> }
  | { readonly type: 'image-ref'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file-ref'; readonly attachment: FileAttachmentRef }

/** Complete model selection for one Session. */
export interface ModelSelection {
  readonly provider: string
  readonly model: string
  /**
   * Optional model-group id whose links route this Session's requests. The
   * provider/model pair is the group's active link; an unknown or absent group
   * keeps single-model routing.
   */
  readonly chain?: string
  readonly reasoningEffort?: string
}

/**
 * Host fold state for durable model selection. Kept structural to the wire
 * {@link ModelSelection} so this browser-safe module does not import the host
 * Agent runtime; the registered unit in `./model-selection-projection.ts`
 * carries the same shape.
 */
export interface ModelSelectionProjectionState {
  /** Selection used by the latest recorded model request. */
  readonly lastUsed: ModelSelection | null
  /** Later recorded selection not yet used by a matching model request. */
  readonly pending: ModelSelection | null
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/**
 * Provenance of one catalog capacity. `default` means no source stated the
 * value and a route fallback stands in for execution, not a disclosed limit.
 */
export type ModelCatalogCapacitySource = 'configured' | 'discovered' | 'installed' | 'default'

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** Provider-owned input context capacity in tokens, when known. */
  readonly contextWindow?: number
  /**
   * Provenance of {@link contextWindow}; absent means the adapter did not
   * label it, while `default` names a route fallback rather than a disclosed
   * capacity.
   */
  readonly contextWindowSource?: ModelCatalogCapacitySource
  /**
   * Maximum input (prompt-side) tokens when configuration or discovery stated
   * it separately from {@link contextWindow}; never derived or defaulted.
   */
  readonly maxInputTokens?: number
  /**
   * Provenance of {@link maxInputTokens}; absent means the adapter did not
   * label it, while `default` names a route fallback rather than a disclosed
   * prompt-side cap.
   */
  readonly maxInputTokensSource?: ModelCatalogCapacitySource
  /**
   * Output-token capability of the model. A value whose
   * {@link maxTokensSource} is `default` is the route's execution fallback,
   * not a disclosed cap.
   */
  readonly maxTokens?: number
  /** Provenance of {@link maxTokens}; absent means the adapter did not label it. */
  readonly maxTokensSource?: ModelCatalogCapacitySource
  /**
   * Adapter-configured per-request output cap materialized when callers omit
   * one; a request budget, distinct from the {@link maxTokens} capability.
   */
  readonly defaultMaxTokens?: number
  /**
   * Effective request input modalities; absent means unknown, while a present
   * list is the exact set the adapter sends.
   */
  readonly inputModalities?: readonly ModelModality[]
  /**
   * Input modalities a catalog or endpoint advertised, including tokens no
   * native request encoding carries yet.
   */
  readonly advertisedInputModalities?: readonly ModelModality[]
  /** Whether a source stated tool-call support; absent means undisclosed. */
  readonly tools?: boolean
  /**
   * Whether this row's facts rest on labeled id-hints or on no disclosure at
   * all. Absent means the row's stored settings record carried no unverified
   * marker; a picker renders the tag only for `true`.
   */
  readonly unverified?: boolean
  /** Advertised effort identifiers no selectable level accepts. */
  readonly unsupportedReasoningEfforts?: readonly string[]
  readonly reasoning?: ModelReasoning
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

/** One client-requested mutation of a still-pending queue item. */
export type QueueAction =
  | {
    readonly kind: 'edit'
    /** Non-empty text-only replacement content. */
    readonly content: readonly TextBlock[]
  }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }
  | {
    readonly kind: 'wake'
    /** Deliver this item now as its own next turn, waking an idle Agent. */
  }

/** One Session list entry. */
export interface SessionSummary {
  /** Whether this Session currently owns a live Agent. */
  readonly agentAvailable: boolean
  /** Current for attached Sessions; otherwise the persistence format status when reported. */
  readonly formatStatus?: 'current' | 'migration-required'
  readonly sessionId: SessionId
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: SessionId
  readonly origin?: 'subagent'
  readonly cwd?: string
  /**
   * Workspace the Session is accounted to, using the same ids the Web
   * sidebar and `workspace.list`/`workspace.follow` report. Absent when the
   * Session's directory is not registered as a Workspace.
   */
  readonly workspaceId?: WorkspaceId
  /** Display title of {@link workspaceId}, when that Workspace is registered. */
  readonly workspaceTitle?: string
  readonly agentPreset?: string
  /** Peer devices whose agents prompted this Session, for the sidebar badge. */
  readonly peerParticipants?: readonly string[]
  readonly projections?: SessionProjectionHints
}

/** What one search request matches: title/id metadata, message content, or both (the default). */
export type SessionSearchScope = 'all' | 'metadata' | 'content'

/** One Session search result, with a row summary so an unloaded Session can render and open. */
export interface SessionSearchItem {
  readonly sessionId: SessionId
  /** Literal excerpt around the matching message content; empty for a title/id match. */
  readonly snippet: string
  /** What matched this hit; absent from older Hosts and read as message content. */
  readonly match?: 'metadata' | 'content'
  /**
   * Host Session-list row for this hit when returned by the Host. Carries the
   * title projection and Workspace identity so the browser renders and opens a
   * Session outside its loaded list window without walking older pages.
   */
  readonly summary?: SessionSummary
}

/** Half-open [start, end) span shadowed by a user-origin revert-commit. */
export interface SessionRevertShadowRange {
  /** Inclusive lower bound: the start of the replaced span (fromSeq). */
  readonly start: number
  /** Exclusive upper bound: the seq of the replacement user message. */
  readonly end: number
}

/** One durable variant edge of a user-message iteration group. */
export interface SessionIterationEdgeVariant {
  /** The variant user-message seq. */
  readonly seq: number
  /** The variant `seq` replaced (the tree edge), or null when the marker named none. */
  readonly previousSeq: number | null
}

/**
 * One user-message iteration group folded from `revert/iteration` markers and
 * the pre-marker `surfaceOp.startSeq` fallback. Variants are in durable
 * creation order; a branch is represented by `previousSeq`, not by a second
 * list. `activeVariantSeq` is the variant currently representing the group
 * position (a compaction checkpoint citing it keeps it active) or null when a
 * later user-origin commit shadowed the whole group.
 */
export interface SessionIterationEdge {
  /** Seq of the original variant (the group key). */
  readonly anchorSeq: number
  /** Variant currently representing the group position, or null. */
  readonly activeVariantSeq: number | null
  /** Every known variant in creation order. */
  readonly variants: readonly SessionIterationEdgeVariant[]
}

/** File-revert conflict awaiting operator resolution (enpoi-file-revert). */
export interface RevertFileConflict {
  readonly conflictId: string
  readonly targetKey: string
  readonly displayPath: string
  readonly state: 'conflict' | 'missing' | 'unavailable'
  readonly reason: string
  readonly mode?: 'revert' | 'restore'
  readonly boundarySeq?: number | null
  readonly spanStartSeq?: number
  readonly targetBlobSha?: string | null
  readonly targetAbsent?: boolean
  readonly spanPreExisted?: boolean
}

/** One file's revert outcome after a resolution (enpoi-file-revert). */
export interface RevertFileOutcome {
  readonly status: string
  readonly fromSha?: string | null
  readonly toSha?: string | null
  readonly dest?: string
  readonly reason?: string
}

/** Maximum number of Sessions returned by one search. */
export const SESSION_SEARCH_RESULT_LIMIT = 20

/** Maximum search snippet length in Unicode code points. */
export const SESSION_SEARCH_SNIPPET_MAX_CODE_POINTS = 240

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** A wait observation ended before a stopping state; the caller should reread. */
    'session/observation-ended': Record<string, never>
    /** No state arrived before the deadline; a timeout after a state returns its value instead. */
    'session/wait-timeout': Record<string, never>
    'session/provider-credentials-unavailable': Record<string, never>
    'session/provider-models-unavailable': { readonly provider: string }
    'session/model-unavailable': { readonly provider: string; readonly model: string }
    'session/conflict': {
      readonly sessionId: SessionId
      readonly requestedCwd: string
      readonly existingCwd?: string
    }
    'session/projections-unavailable': Record<string, never>
    /** The stored Session exists but its log or projections cannot be read. */
    'session/corrupt': { readonly sessionId: SessionId }
    'session/writer-held': { readonly sessionId: SessionId }
    'session/agent-busy': { readonly reason: string }
    'session/invalid-time-zone': { readonly value: string }
    'session/workspace-attach-failed': { readonly sessionId: SessionId; readonly workspaceId: string }
    'agent-preset/conflict': {
      readonly sessionId: SessionId
      readonly requestedPreset: string
    }
    'session/attachment-invalid': { readonly reason: string }
    'session/queue-item-not-found': { readonly itemId: MessageId }
    'session/steer-unavailable': { readonly itemId: MessageId }
    'session/title-invalid': { readonly sessionId: SessionId }
    'session/fork-unavailable': { readonly sessionId: SessionId }
    'session/migration-required': { readonly sessionId: SessionId }
    /** The content search index is still being built; retry shortly. */
    'session/search-indexing': Record<string, never>
    'subagent/not-found': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
    }
    'subagent/catalog-diagnostic': {
      readonly parentSessionId: SessionId
      readonly childSessionId: SessionId
      readonly reason: 'corrupt' | 'unsupported' | 'unavailable'
    }
    'session-not-found': { readonly sessionId: SessionId }
    'revert-invalid': { readonly sessionId: SessionId; readonly atSeq?: number }
    'file-revert-unavailable': { readonly sessionId: SessionId }
    /** The bridge plugin refused the resolution: the conflict id names no actionable card. */
    'file-revert-invalid': { readonly sessionId: SessionId; readonly conflictId: string; readonly reason: string }
    /** An operator context repair request is malformed or targets an ineligible event. */
    'session/context-repair-invalid': { readonly sessionId: SessionId; readonly reason: string }
    /** The previewed Session head or target changed before apply. */
    'session/context-repair-stale': {
      readonly sessionId: SessionId
      readonly expectedHeadSeq: number
      readonly actualHeadSeq: number
    }
    /** A repair requires an idle, quiescent live Session with no active descendants. */
    'session/context-repair-busy': { readonly sessionId: SessionId; readonly reason: string }
    /** The mounted persistence provider cannot expose a supported physical artifact. */
    'session/context-repair-unsupported-persistence': {
      readonly sessionId: SessionId
      readonly reason: string
    }
    /** The canonical artifact could not be backed up; no Session write was attempted. */
    'session/context-repair-backup-failed': { readonly sessionId: SessionId; readonly reason: string }
    /** The append or its post-append durability barrier failed after the plan was accepted. */
    'session/context-repair-failed': {
      readonly sessionId: SessionId
      readonly reason: string
      readonly receiptPath?: string
    }
  }
}

/** Which invocation surface a skill catalog read is for. */
export type SkillListInvocation = 'user' | 'model' | 'all'

/** Session-addressed request for the skill catalog. */
export interface SkillListRequest {
  readonly sessionId: SessionId
  /**
   * Invocation surface to filter by. Defaults to `user` (the composer's
   * human-invocable catalog); `model` is the runtime's model-facing catalog
   * (`<available_skills>`), so a capability panel can show exactly what the
   * agent receives; `all` returns every skill the Session can see.
   */
  readonly invocation?: SkillListInvocation
}

/** One skill available to one of the Session's invocation surfaces. */
export interface SkillEntry {
  /** Absolute SKILL.md path when supplied by a filesystem provider. */
  readonly path?: string
  /** Kebab-case identifier referenced as `/name`. */
  readonly name: string
  /** Short routing description. */
  readonly description: string
  /** Optional extra routing guidance. */
  readonly whenToUse?: string
  /** Whether the same skill is also advertised to the model. */
  readonly modelInvocable: boolean
  /** Whether the skill is also user-invocable (the composer's `/name`). */
  readonly userInvocable?: boolean
  /** Discovery source bucket (`bundled`, `user-dsh`, `project-agents`, `custom`, …). */
  readonly source?: string
}

/** Human-invocable skills visible through one Session's composition. */
export interface SkillListValue {
  readonly skills: readonly SkillEntry[]
}

/** Which archive-set rows a Session listing includes. */
export type SessionListArchivedFilter = 'include' | 'exclude' | 'only'

/** Optional scoped-window filters shared by the sidebar's Workspace and Other windows. */
export interface SessionGroupWindowOptions {
  /** Archive visibility applied before pagination; omitted keeps every row. */
  readonly archived?: SessionListArchivedFilter
  /** Exclude blank placeholder Sessions before pagination; omitted keeps them. */
  readonly nonBlank?: boolean
}

/** Session list request. */
export interface SessionListRequest {
  /** Opaque continuation cursor from a previous page; omitted starts at the newest row. */
  readonly cursor?: string
  /** Requested rows for this page; omitted uses the deployment page size. */
  readonly limit?: number
  /**
   * Restrict the catalog window to Sessions accounted to this Workspace, using
   * the same Workspace identity list rows carry. Absent keeps the global
   * newest-first catalog. Mutually exclusive with `ungrouped`.
   */
  readonly workspaceId?: WorkspaceId
  /**
   * Restrict the catalog window to Sessions outside every Workspace account,
   * including rows whose cwd is no registered Workspace root. Mutually
   * exclusive with `workspaceId`.
   */
  readonly ungrouped?: boolean
  /**
   * Exclude subagent-origin Sessions before pagination so a Workspace's root
   * Sessions page without walking its subagent children. Defaults to false,
   * preserving every row for callers that omit the field.
   */
  readonly rootsOnly?: boolean
  /**
   * Archive-set visibility applied before pagination when a scoped window is
   * requested. Omitted preserves the legacy all-rows global catalog.
   */
  readonly archived?: SessionListArchivedFilter
  /**
   * Exclude blank placeholder Sessions before pagination. Defaults to false,
   * preserving every row for callers that omit the field.
   */
  readonly nonBlank?: boolean
}

/** Session list response value: one bounded window of the newest-first rows. */
export interface SessionListValue {
  readonly items: readonly SessionSummary[]
  /** Opaque cursor for the next older window; absent when this page ends the list. */
  readonly nextCursor?: string
  /**
   * Exact number of rows matching the requested scope and filters. Present for
   * scoped windows so sidebar counts match what can be opened, excluding
   * missing files and filtered archive/blank rows.
   */
  readonly total?: number
  /**
   * Aggregate count of visible root Sessions per cwd across the whole catalog,
   * keyed by the normalized cwd string (trailing separators removed). Lets the
   * sidebar render collapsed cwd folders with their real counts before every
   * member row has been paged in. Absent when the deployment cannot enumerate
   * the catalog cheaply.
   */
  readonly cwdCounts?: Readonly<Record<string, number>>
}

/** Session search request. */
export interface SessionSearchRequest {
  readonly query: string
  /**
   * Which sources this request matches; omitted matches title/id metadata and
   * message content together so older callers keep one combined result.
   */
  readonly scope?: SessionSearchScope
}

/** Session search response value. */
export interface SessionSearchValue {
  readonly items: readonly SessionSearchItem[]
  readonly hasMore: boolean
}

/**
 * Aggregate execution latch of one Session (doc 69 §8 correction 3, doc 70
 * §4). `waiting_approval` covers pending approvals and pending user questions:
 * either ask kind means a human must act before the turn can proceed.
 */
export type SessionLatch = 'running' | 'waiting_approval' | 'waiting_subagents' | 'idle'

/** Structured turn failure preserved from a durable `turn/end`. */
export interface SessionTurnError {
  readonly code: string
  readonly message: string
  readonly provider?: string
  readonly model?: string
}

/** One turn terminal with its durable reason, at the event time it committed. */
export interface SessionTurnTerminal {
  readonly turn: number
  readonly reason: 'completed' | 'aborted' | 'blocked' | 'error' | 'max-tokens' | 'interrupted' | 'forked'
  readonly at: number
  readonly error?: SessionTurnError
}

/**
 * One pending ask a human must settle: a durable approval ask (identified by
 * its `approval/asked` id) or a process-local user question (identified by the
 * id this host mints when the answerer waterfall admits it).
 */
export type SessionPendingAsk =
  | {
    readonly kind: 'approval'
    /** The durable `approval/asked` id. */
    readonly askId: string
    readonly toolName: string
    readonly callId?: string
    readonly reason?: string
    readonly since: number
  }
  | {
    readonly kind: 'question'
    /** Host-minted process-local question id (no durable event exists). */
    readonly askId: string
    readonly questions: readonly SessionQuestionItem[]
    readonly since: number
  }

/**
 * One displayed question, mirroring the user-questions seam's own item fields
 * structurally. The Session Controller consumes the seam over `ctx.get`, so it
 * does not import that package's type into its own compilation face.
 */
export interface SessionQuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

/** One attributed human or peer action, from durable prompt and abort facts. */
export interface SessionParticipantAction {
  readonly action: 'prompt' | 'cancel'
  readonly actor: ParticipantTag
  readonly at: number
}

/** One Session's current routing selection (doc 69 §10.3). */
export interface SessionModelSelection {
  readonly provider: string
  readonly model: string
  readonly chain?: string
}

/** Durable latch facts folded from one Session's own event log. */
export interface ExecutionStateProjectionState {
  /** Open turn number, or null between turns. */
  readonly openTurn: number | null
  /** `turn/start` time of the open turn, or null. */
  readonly openTurnSince: number | null
  /** Most recent `turn/end`, or null while no turn has ended. */
  readonly lastTurnEnd: SessionTurnTerminal | null
  /** Most recent attributed participant action, or null when none is attributed. */
  readonly lastParticipantAction: SessionParticipantAction | null
  /** Approval asks with no matching `approval/decided`, oldest first. */
  readonly pendingApprovals: readonly SessionPendingApproval[]
}

/** One pending approval ask inside {@link ExecutionStateProjectionState}. */
export interface SessionPendingApproval {
  readonly askId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly since: number
}

/**
 * Read the aggregate execution latch of one attached Session. A host latch is
 * authoritative: it is computed from the live Agent registry, the process-local
 * question waterfall, and the durable `executionState` projection, never by
 * crawling child streams.
 */
export interface SessionExecutionStateRequest {
  readonly sessionId: SessionId
}

/**
 * The host-published execution state (doc 70 §4). `descendantsExact` is false
 * when this host cannot prove the descendant count is complete (a live child or
 * an active run whose parent chain does not resolve inside this process).
 */
export interface SessionExecutionStateValue {
  readonly latch: SessionLatch
  /** Commit time of the fact that established the current latch. */
  readonly since: number
  readonly source: 'host-latch'
  /** Live children below this Session, quiet children included. */
  readonly activeDescendants: number
  /** Whether {@link activeDescendants} is provably complete. */
  readonly descendantsExact: boolean
  /** Pending approvals and questions, oldest first. */
  readonly pendingAsks: readonly SessionPendingAsk[]
  readonly lastTurnEnd?: SessionTurnTerminal
  readonly lastParticipantAction?: SessionParticipantAction
  readonly model?: SessionModelSelection
}

/** One recent tool call in a Session digest, previews bounded by the digest. */
/**
 * One durable attempt failure from the LLM seam (`llm/attempt-failed`): a
 * request attempt that failed before commit and was replaced by another model
 * link or key-pool identity. Bounded previews only — never a full payload.
 */
export interface SessionDigestFailure {
  readonly seq: number
  readonly provider: string
  readonly model: string
  readonly code: string
  /** Bounded, single-line preview of the provider failure message. */
  readonly message: string
  /** 1-based link index inside a model group, when the failure came from one. */
  readonly link?: number
  /** Key-pool identity that failed, when the failure came from a rotation. */
  readonly identity?: string
  /** The link or identity that answered next, when the record names one. */
  readonly next?: { readonly provider: string; readonly model: string }
}

export interface SessionDigestToolCall {
  readonly tool: string
  readonly status: 'ok' | 'error' | 'running'
  readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }
  /** Raw call arguments, truncated for display. */
  readonly argumentPreview?: string
  /** Result text, truncated for display. */
  readonly resultPreview?: string
  /** Full UTF-16 size of the raw argument string, before truncation. */
  readonly argumentChars?: number
  /** Full UTF-16 size of the result text, before truncation. */
  readonly resultChars?: number
  /** Durable seq of the call (or its result when one was witnessed). */
  readonly seq?: number
}

/** One injected context block in a Session digest, in log order. */
export interface SessionDigestInjection {
  /** The producer-declared source kind of the injected message. */
  readonly kind: string
  /** Snapshot section names or notice summary, truncated. */
  readonly label?: string
  /** UTF-16 code units this injection contributes. */
  readonly chars: number
  readonly seq: number
}

/** One child in a Session digest's subagent tree. */
export interface SessionDigestSubagent {
  readonly childSessionId: SessionId
  readonly mode: 'one-shot' | 'continuable' | 'unknown' | 'external'
  /** Whether the child suppresses settlement traffic to its parent. */
  readonly quiet: boolean
  readonly status: 'running' | 'idle' | 'inactive'
  /** First prompt text or durable creation label, truncated. */
  readonly queryPreview?: string
  /** The child Session's agent preset, when its header names one. */
  readonly preset?: string
  /** Commit time of the child's last witnessed event; settlement is `status: 'inactive'`. */
  readonly settledAt?: number
}

/** At-a-glance Session digest request (doc 69 §9.1). */
export interface SessionDigestRequest {
  readonly sessionId: SessionId
  /** Recent tool calls to include; defaults to 10 and is clamped to at most 50. */
  readonly recentTools?: number
}

/**
 * The debug surface's one-call Session view: the execution latch, the current
 * model, the last attributed action, recent tool traffic, the injection index,
 * the subagent tree, and pending interactions. Every preview is truncated and
 * the value carries no credentials or captured request bodies.
 */
export interface SessionDigestValue {
  readonly sessionId: SessionId
  readonly state: SessionExecutionStateValue
  readonly model?: SessionModelSelection
  readonly lastParticipantAction?: SessionParticipantAction
  /** Durable pre-commit attempt failures (model-group links, pool identities), newest first. */
  readonly recentFailures: readonly SessionDigestFailure[]
  readonly recentToolCalls: readonly SessionDigestToolCall[]
  readonly injectionIndex: readonly SessionDigestInjection[]
  readonly subagentTree: readonly SessionDigestSubagent[]
  readonly pendingInteractions: readonly SessionPendingAsk[]
  /** Cumulative provider token buckets, when the token-meter projection is composed. */
  readonly usage?: SessionUsageTokens
  /** Context-compaction machinery observed in the bounded tail. */
  readonly compaction?: SessionDigestCompaction
}

/** Context-compaction activity witnessed in one digest's bounded tail. */
export interface SessionDigestCompaction {
  /** `compaction/start` events inside the tail window. */
  readonly count: number
  /** Whether the newest compaction event is a start with no later end. */
  readonly active: boolean
  /** Commit time of the most recent compaction event. */
  readonly lastAt?: number
}

/** Read one Session's cumulative provider token usage and its currency cost, if priced. */
export interface SessionUsageRequest {
  readonly sessionId: SessionId
}

/** Disjoint provider-reported token buckets for a complete Session log. */
export interface SessionUsageTokens {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** Why a Session cost cannot be projected from the Host's public surface. */
export interface SessionCostUnavailable {
  readonly available: false
  /** Stable machine reason for the absent value. */
  readonly reason: 'no-pricing-source'
  /** Human-readable detail safe for display. */
  readonly detail: string
}

/** Per-Session usage answer: token totals always, currency cost only when priced. */
export interface SessionUsageValue {
  readonly sessionId: SessionId
  /** Cumulative provider usage; absent when the token-meter projection is not composed. */
  readonly usage?: SessionUsageTokens
  /**
   * Currency cost. The Host's model pricing is adapter-owned catalogue
   * metadata that the public LLM seam does not expose and that records zero
   * billed cost, so a Remote caller cannot compute a session total honestly.
   */
  readonly cost: SessionCostUnavailable
}

/**
 * Read one Session's most recent captured main model request from the LLM
 * seam's per-Session wire store.
 */
export interface SessionRequestSnapshotRequest {
  readonly sessionId: SessionId
  /**
   * Also return the secret-bearing bodies: full system text, tool schemas, and
   * message bodies. The default summary exposes digests and sizes only.
   */
  readonly includeBodies?: boolean
}

/** One request message's summary row. */
export interface SessionRequestSnapshotMessage {
  /** Provider-neutral conversation role. */
  readonly role: string
  /** UTF-16 code units this message contributes to the request. */
  readonly chars: number
}

/** Fields shared by every request-snapshot response. */
export interface SessionRequestSnapshotBase {
  /** Capture time in epoch milliseconds. */
  readonly capturedAt: number
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  /** System-prompt size and SHA-256; null when the request carried no system prompt. */
  readonly system: { readonly chars: number; readonly sha256: string } | null
  /** Tool names in request order. */
  readonly tools: readonly string[]
  readonly messages: readonly SessionRequestSnapshotMessage[]
  /** Whether the secret-bearing bodies are included. */
  readonly bodiesIncluded: boolean
}

/** Summary-only response; safe to expose without the request bodies. */
export interface SessionRequestSnapshotSummary extends SessionRequestSnapshotBase {
  readonly bodiesIncluded: false
  /** Present when bodies were requested but the capture is size-capped. */
  readonly bodiesOmitted?: 'size-cap'
}

/** Secret-bearing bodies of one captured model request. */
export interface SessionRequestSnapshotBodies {
  /**
   * Full system prompt. Loop-built requests carry it as the leading system
   * message, resolved here; null when the request carried none.
   */
  readonly system: string | null
  /** Tool schemas exactly as sent; secret-bearing JSON. */
  readonly tools: readonly JsonValue[]
  /** Message bodies exactly as sent; secret-bearing JSON. */
  readonly messages: readonly JsonValue[]
}

/** Full response including the secret-bearing bodies (`includeBodies: true`). */
export interface SessionRequestSnapshotFull extends SessionRequestSnapshotBase {
  readonly bodiesIncluded: true
  readonly bodies: SessionRequestSnapshotBodies
}

/** Response value of `session.requestSnapshot`. */
export type SessionRequestSnapshotValue = SessionRequestSnapshotSummary | SessionRequestSnapshotFull

/** Session creation or explicit-id adoption request. */
export interface SessionCreateRequest {
  /** Workspace the Session joins; exclusive with `cwd`. */
  readonly workspaceId?: WorkspaceId
  /** Directory the Session owns when no Workspace is named. */
  readonly cwd?: string
  /** Blank Session to reuse while it is reusable, or the identity of a new Session when none is stored under it. */
  readonly sessionId?: SessionId
  /** Preset the Session runs, replacing a reused Session's recorded preset; the configured default when omitted. */
  readonly agentPreset?: string
}

/** Session creation response value. */
export interface SessionCreateValue {
  /** The created or reused Session, which may differ from the requested `sessionId`. */
  readonly sessionId: SessionId
  /** Preset the Session runs, when the deployment composes a preset roster. */
  readonly agentPreset?: string
}

/** Session model-selection request. */
export interface SessionSelectModelRequest extends ModelSelection {
  readonly sessionId: SessionId
  /**
   * Whether the selection also becomes the deployment default. Callers that
   * route one Session without touching every later Session (peer-originated
   * creates) pass `false`; omitted means `true` and the default is saved.
   */
  readonly persistDefault?: boolean
}

/** Accepted model selection after Host resolution. */
export interface SessionSelectModelValue {
  readonly selected: ModelSelection
}

/** Session rename request. */
export interface SessionRenameRequest {
  readonly sessionId: SessionId
  readonly title: string
}

/** Normalized title and the durable event position that committed it. */
export interface SessionRenameValue {
  readonly title: string
  readonly seq: number
}

/** Session fork request. */
export interface SessionForkRequest {
  readonly sessionId: SessionId
  /** Exact inclusive source event seq; omission selects the latest completed-turn prefix. */
  readonly atSeq?: number
  /** False asks the Host to check for required migration before forking. Defaults to true. */
  readonly allowMigration?: boolean
}

/** Identity of a newly forked Session. */
export interface SessionForkValue {
  readonly sessionId: SessionId
}

/** Session prompt request. */
export interface SessionPromptRequest {
  /** Client-minted identity persisted on the accepted inbox input, including empty continuation. */
  readonly requestId: SessionRequestId
  readonly sessionId: SessionId
  readonly mode: 'queue' | 'steer'
  /**
   * Strict peer steer guard: the turn the caller intended. The native
   * synchronous enqueue refuses when the open turn changed; Web callers omit it.
   */
  readonly expectedTurn?: number
  /** Non-whitespace text or attachments; an empty array continues an eligible failed idle Session. */
  readonly content: readonly PromptContentPart[]
  readonly clientTimeZone?: string
  /** Who is prompting, when the caller is a peer rather than a local browser. */
  readonly participant?: ParticipantTag
  /** When set, this prompt commits an active revert: the new user message shadows the reverted span via surfaceOp replace. */
  readonly revertFromSeq?: number
}

/** Receipt after one prompt enters the target Agent inbox. */
export interface SessionPromptValue {
  readonly accepted: true
}

/** Durable image read request. */
export interface SessionAttachmentRequest {
  /** Gateway permission scope only; neither Session existence nor its image references are checked. */
  readonly sessionId: SessionId
  readonly attachment: ImageAttachmentRef
}

/** Durable image read response value. */
export interface SessionAttachmentValue {
  /** Supplied reference after ID, format, byte length, and dimensions verification; display fields are preserved. */
  readonly attachment: ImageAttachmentRef
  readonly data: string
}

/** Pending queue mutation request. */
export interface SessionUpdateQueueRequest {
  readonly sessionId: SessionId
  readonly itemId: MessageId
  readonly action: QueueAction
}

/** Receipt after one pending queue mutation commits. */
export interface SessionUpdateQueueValue {
  readonly accepted: true
}

/** Active-turn cancellation request. */
export interface SessionCancelRequest {
  readonly sessionId: SessionId
  /** Who asked for the cancellation, when the caller is a peer rather than a local browser. */
  readonly participant?: ParticipantTag
  /**
   * What the stop asks for. `detach` abandons only the aborted turn and leaves
   * live continuable descendants running; `stop-all` also parks them. Absent
   * keeps the pre-intent behaviour (`stop-all`) for callers that never send one.
   */
  readonly intent?: 'detach' | 'stop-all'
}

/** Receipt after cancellation is admitted to the live Agent. */
export interface SessionCancelValue {
  readonly accepted: true
}

/** Conversation revert request (revert-from-here on a user message). */
export interface SessionRevertRequest {
  readonly sessionId: SessionId
  readonly atSeq: number
  /** Who asked for the revert, when the caller is a peer rather than a local browser. */
  readonly participant?: ParticipantTag
}

/** One durable text or attachment block restored to the composer with a reverted query. */
export type SessionRevertContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }

/** Revert receipt with the reverted query text and durable content for the input card. */
export interface SessionRevertValue {
  readonly accepted: true
  readonly revertedText: string
  /**
   * Reverted query content in original block order; attachments cite durable
   * references, never bytes. An older host omits it, leaving only text.
   */
  readonly revertedContent?: readonly SessionRevertContentPart[]
  readonly revertedCount: number
  /**
   * Set only when the host could not arm a boundary. Current hosts reject an
   * unusable anchor (`revert-invalid`) and arm every valid one, so this field
   * is read-only compatibility for older hosts.
   */
  readonly noop?: boolean
  /** Operator-facing reason when `noop` is set. */
  readonly notice?: string
}

/** Revert restore request (restoreSeq omitted restores everything). */
export interface SessionRevertRestoreRequest {
  readonly sessionId: SessionId
  readonly restoreSeq?: number
}

/** Restore receipt. */
export interface SessionRevertRestoreValue {
  readonly accepted: true
}

/** One listed iteration variant with a bounded preview (never full media bytes). */
export interface SessionIterationVariant {
  /** The variant user-message seq. */
  readonly seq: number
  /** The variant `seq` replaced (the tree edge), or null when unknown. */
  readonly previousSeq: number | null
  /** Event time (unix epoch milliseconds). */
  readonly time: number
  /** Whether the variant is currently a surface node or cited by the checkpoint representing it. */
  readonly surfaceActive: boolean
  /** Capped text preview; absent when the variant carries no text. */
  readonly text?: string
  /** Image/file attachment ids referenced by the variant; bytes stay behind `attachment`. */
  readonly attachmentIds?: readonly string[]
}

/** One listed iteration group. */
export interface SessionIterationGroup {
  /** Seq of the original variant (the group key). */
  readonly anchorSeq: number
  /** Variant currently representing the group position, or null. */
  readonly activeVariantSeq: number | null
  /** Variants in creation order, bounded by the request limit. */
  readonly variants: readonly SessionIterationVariant[]
}

/** Iteration list request; `anchorSeq` narrows to one group. */
export interface SessionRevertIterationsRequest {
  readonly sessionId: SessionId
  /** When set, list only the group anchored at this seq. */
  readonly anchorSeq?: number
  /** Maximum groups and maximum variants per group; the Host caps oversized values. */
  readonly limit?: number
  /** Backwards variant cursor: return variants created before this seq. */
  readonly beforeVariantSeq?: number
}

/** Iteration list value; previews are capped and media is referenced, never embedded. */
export interface SessionRevertIterationsValue {
  readonly groups: readonly SessionIterationGroup[]
}

/** Iteration restore request; `requestId` is the idempotency key of the branch switch. */
export interface SessionRevertIterationRestoreRequest {
  readonly sessionId: SessionId
  /** The variant whose branch becomes the active surface. */
  readonly variantSeq: number
  /** Client-minted identity used for an idempotent retry of the same switch. */
  readonly requestId: SessionRequestId
}

/** Iteration restore receipt; the branch switch is durable and appends no message. */
export interface SessionRevertIterationRestoreValue {
  readonly accepted: true
}

/** Session-log verification request (host operator command). */
export interface SessionVerifyLogRequest {
  readonly sessionId: SessionId
}

/** Session-log verification receipt. */
export interface SessionVerifyLogValue {
  /** True when no error-severity invariant was violated. */
  readonly ok: boolean
  /** Number of committed (contiguous, well-formed) events walked. */
  readonly committedEventCount: number
  /** Every finding, in log order where a seq applies. */
  readonly issues: readonly SessionVerifyIssue[]
}

/** Session-log self-heal request (host operator command). */
export interface SessionRepairLogRequest {
  readonly sessionId: SessionId
}

/** Session-log self-heal receipt. */
export interface SessionRepairLogValue {
  /** True when the repaired derived view satisfies every repairable invariant. */
  readonly ok: boolean
  /** Number of committed events in the repaired view. */
  readonly committedEventCount: number
  /** Every repair applied, in order. */
  readonly repairs: readonly SessionRepairAction[]
  /** Remaining findings after repair (only unrepairable ones). */
  readonly issues: readonly SessionVerifyIssue[]
}

/** Opaque one-use identity of a prepared context-repair preview. */
export type ContextRepairPreviewId = Branded<'context-repair-preview-id'>

/** Digest binding one apply to the exact previewed plan. */
export type ContextRepairFingerprint = Branded<'context-repair-fingerprint'>

/** One single-line correction inside a generated context message. */
export interface SessionContextRepairTarget {
  /** Seq of the active generated `user/message` surface node. */
  readonly seq: number
  /** Zero-based index of the existing text block to correct. */
  readonly blockIndex: number
  /** SHA-256 of the complete existing block text. */
  readonly expectedBlockSha256: string
  /** SHA-256 of the unique existing line the replacement addresses. */
  readonly expectedOldLineSha256: string
  /** One non-empty replacement line; it must not contain a line break. */
  readonly replacementLine: string
}

/**
 * Read-only preview request. The caller may bind the preview to a head it
 * already observed; when omitted, preview captures the current head and apply
 * is fenced to it anyway.
 */
export interface SessionContextRepairPreviewRequest {
  readonly sessionId: SessionId
  readonly target: SessionContextRepairTarget
  /** Inclusive current head seq the caller expects; requires the hash as a pair. */
  readonly expectedHeadSeq?: number
  /** SHA-256 of the canonical head event the caller expects. */
  readonly expectedHeadSha256?: string
}

/** One derived model message label in a detached context projection. */
export interface ContextRepairProjectionMessage {
  readonly seq: number
  readonly role: string
  readonly sourceKind: string
  /** SHA-256 of the derived role, source, and content. */
  readonly sha256: string
}

/** Deterministic derived-context view; bodies stay out of this metadata. */
export interface ContextRepairProjection {
  /** Inclusive log head this view covers. */
  readonly headSeq: number
  /** Active model-surface event seqs in model order. */
  readonly activeSeqs: readonly number[]
  readonly messages: readonly ContextRepairProjectionMessage[]
  /** SHA-256 of the ordered labels, seqs, and per-message digests. */
  readonly sha256: string
}

/** Read-only preview value returned to the authorized operator. */
export interface SessionContextRepairPreviewValue {
  readonly previewId: ContextRepairPreviewId
  readonly fingerprint: ContextRepairFingerprint
  readonly sessionId: SessionId
  readonly head: { readonly seq: number; readonly sha256: string }
  readonly target: {
    readonly seq: number
    readonly sourceKind: 'compact-checkpoint' | 'enpoi-keeper'
    readonly blockIndex: number
    readonly blockSha256: string
    readonly oldLineSha256: string
  }
  readonly before: ContextRepairProjection
  readonly after: ContextRepairProjection
  /** Minimal exact change; the old and replacement lines are operator-only content. */
  readonly diff: {
    readonly targetSeq: number
    readonly blockIndex: number
    readonly oldLine: string
    readonly replacementLine: string
    readonly oldBlockSha256: string
    readonly newBlockSha256: string
    readonly surfaceOp: { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
    readonly sourceEventSeqs: readonly number[]
  }
}

/** One-use apply request. The replacement text is the stored preview plan's text. */
export interface SessionContextRepairApplyRequest {
  readonly sessionId: SessionId
  readonly previewId: ContextRepairPreviewId
  readonly fingerprint: ContextRepairFingerprint
}

/** Durable receipt metadata for one apply attempt. */
export interface SessionContextRepairReceipt {
  /** `applied` means the append and its durability barrier committed; `partial` means only the append did. */
  readonly status: 'applied' | 'partial'
  /** Private receipt directory under the configured backup root. */
  readonly directory: string
  /** Immutable prepared receipt with the old and replacement text for explicit rollback. */
  readonly preparedPath: string
  /** Immutable final receipt, when it was written. */
  readonly finalPath?: string
  /** Private copy of the canonical persistence artifact. */
  readonly backupPath: string
  readonly backupSha256: string
  readonly artifactPath: string
  readonly artifactSha256: string
  readonly artifactSizeBytes: number
  readonly artifactDev: number
  readonly artifactIno: number
  readonly artifactMtimeMs: number
  readonly artifactMode: number
  /** Provider-decoded canonical head verified from the flushed artifact before the append. */
  readonly logicalHead: { readonly seq: number; readonly sha256: string }
  readonly headBefore: { readonly seq: number; readonly sha256: string }
  /** Assigned seq of the replacement event. */
  readonly appendedSeq: number
  /** Head immediately after the replacement append; paired with {@link next}. */
  readonly headAfter: { readonly seq: number; readonly sha256: string }
  /** Present only for a partial outcome. */
  readonly reason?: string
  /** Present when a committed repair could not write its final receipt or a keeper hook failed. */
  readonly warning?: string
}

/** Apply value: a committed repair, or a guarded partial that names its receipt. */
export interface SessionContextRepairApplyValue {
  readonly status: 'applied' | 'partial'
  readonly receipt: SessionContextRepairReceipt
  /** Derived model context after the append, or the unchanged context for a partial failure. */
  readonly next: ContextRepairProjection
}

/**
 * Process-local notification fired synchronously immediately after a committed
 * context-repair append and before its durability barrier. No Session event is
 * added by this hook: coordination is optional and process-local. The current
 * keeper does not require it because repair continuity reads the authoritative
 * active keeper surface.
 */
export interface SessionContextRepairCommittedEvent {
  readonly sessionId: SessionId
  readonly targetSeq: number
  readonly sourceKind: 'compact-checkpoint' | 'enpoi-keeper'
  readonly oldLine: string
  readonly replacementLine: string
  readonly oldBlockText: string
  readonly newBlockText: string
  readonly preparedReceiptPath: string
  readonly appendedSeq: number
  readonly headAfter: { readonly seq: number; readonly sha256: string }
}

/** File-revert conflict resolution request (bridged to enpoi-file-revert). */
export interface SessionResolveFileConflictRequest {
  readonly sessionId: SessionId
  readonly conflictId: string
  readonly resolution: 'keep' | 'restore' | 'recreate' | 'trash'
}

/** Conflict resolution receipt. */
export interface SessionResolveFileConflictValue {
  readonly accepted: true
}

/** Permanent session deletion request. */
export interface SessionDeleteRequest {
  readonly sessionId: SessionId
}

/** Deletion receipt. */
export interface SessionDeleteValue {
  readonly deleted: true
}

/** Request to open one path prepared by a Session-aware caller on the Host desktop. */
export interface SessionOpenWorkspacePathRequest {
  /** File-manager navigation when requested; omission uses the default application. */
  readonly action?: 'reveal'
  /** Registered application identifier; ignored for reveal. Omission preserves the operating system default. */
  readonly application?: string
  /** Path after best-effort Session workspace resolution, in Host filesystem syntax. */
  readonly path: string
}

/** Confirmation that the Host handed a workspace path to its native opener. */
export interface SessionOpenWorkspacePathValue {
  readonly opened: true
}

/** Client-minted prompt identity used to reconcile optimistic and durable messages. */
export type SessionRequestId = Branded<'session-request-id'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Browser prompt correlation, optional Host-validated time zone, attributed
     * participant, and the caller that submitted the prompt. `principal` is
     * written only for a caller other than the owner, so an absent `principal`
     * means the owner.
     */
    'user-rpc': {
      kind: 'user'
      rpcId: SessionRequestId
      clientTimeZone?: string
      participant?: ParticipantTag
      principal?: Principal
      /** Host-admitted scope; never copied from the client request. */
      authority?: MessageAuthority
    }
    /** Empty retry user message with browser prompt correlation and caller metadata. */
    'retry-rpc': { kind: 'retry'; rpcId: SessionRequestId; clientTimeZone?: string; principal?: Principal }
  }
}

/** Durable identity selecting an ordinary Session or one direct subagent child. */
export type SessionAddress =
  | { readonly kind: 'session'; readonly sessionId: SessionId }
  | {
    readonly kind: 'subagent'
    readonly parentSessionId: SessionId
    readonly childSessionId: SessionId
    readonly mode: 'one-shot' | 'continuable' | 'unknown'
  }

/** One non-activating Session projection read. */
export interface SessionProjectionsRequest {
  readonly sessionId: SessionId
}

/** Exact projections carry their event cut; required migration returns sequence-free cache hints. Null means absent. */
export type SessionProjectionsValue =
  | (SessionProjectionBaseline & { readonly kind: 'sequenced' })
  | { readonly kind: 'migration-required'; readonly values: SessionProjectionValues }
  | null

/** One raw Session event in the Remote journal. */
export interface SessionEventEntry {
  readonly type: 'event'
  readonly event: SessionWireEvent
}

/** Current logical Session metadata carried on the browser wire. */
export interface SessionWireHeader {
  readonly version: number
  readonly id: SessionId
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: SessionId
  /** Whether the Session contains a fork-inherited prefix. */
  readonly isSeeded: boolean
  readonly origin?: 'subagent'
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

/** Browser wire surface operation; replacement endpoints are earlier event seqs in surface order. */
export type SessionWireSurfaceOp =
  | 'append'
  | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }

/** One history-page record with compact Assistant streams embedded inside events. */
export type SessionHistoryRecord = SessionEventEntry

/**
 * Exact Session event envelope accepted by the Client journal adapter.
 * Surface events require surfaceOp; only non-Assistant surface events may cite earlier sources.
 * Durable readers own recognition of merge-extensible event names.
 */
export interface SessionWireEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: JsonValue
  readonly ignorable?: true
  /** Earlier sources on current surface events; opaque JSON on unknown ignorable events. */
  readonly sourceEventSeqs?: JsonValue
  /** Canonical placement on current surface events; opaque JSON on unknown ignorable events. */
  readonly surfaceOp?: JsonValue
}

/** One message-aligned backwards-history request. */
export interface SessionPageRequest {
  readonly address: SessionAddress
  /**
   * Inclusive log cut; omission selects the observed log end. A follow opening
   * reports the cut it covered so a caller can pin the same point.
   */
  readonly throughSeq?: number
  readonly beforeSeq?: number
  readonly maxMessages?: number
  /** Stop at a Turn start after both minima, unless maxMessages or history exhaustion wins. */
  readonly turnWindow?: {
    /** Minimum append-origin user/assistant messages; must not exceed maxMessages. */
    readonly minMessages: number
    /** Minimum Turn starts crossed, including the partial Turn at beforeSeq. */
    readonly minTurns: number
  }
}

/** One live event request for a durable Session address. */
export interface SessionFollowRequest extends Pick<SessionPageRequest, 'maxMessages' | 'turnWindow'> {
  readonly address: SessionAddress
  /** Request background activation; omission leaves the read passive. */
  readonly activate?: boolean
  /** Include process-local assistant presentation frames for the Web client. */
  readonly assistantStream?: true
  /**
   * Inclusive durable seq the Client already holds for this address. Absent
   * on a first open. The Host resumes only when the seq is inside the current
   * append-only log and the dense index equals the seq; otherwise it sends
   * the ordinary full snapshot.
   */
  readonly afterSeq?: SessionSeqCursor
}

/** One active assistant attempt in a reconnect opening snapshot. */
export interface SessionAssistantStreamAttempt {
  readonly attemptId: LlmAttemptId
  /** Last durable Session seq observed when this attempt started. */
  readonly startedAfterSeq: SessionSeqCursor
  readonly turn: number
  readonly step: number
  /** Dense position expected for the next live chunk frame. */
  readonly nextIndex: number
  /** Compact detached stream accumulated at this opening revision. */
  readonly stream: readonly JsonValue[]
}

/** Complete process-local assistant state at one follow opening. */
export interface SessionAssistantStreamBaseline {
  readonly revision: number
  readonly activeAttempt?: SessionAssistantStreamAttempt
}

/** Browser wire form of one process-local assistant frame. */
export type SessionAssistantStreamFrame =
  | {
    readonly type: 'start'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly startedAfterSeq: SessionSeqCursor
    readonly turn: number
    readonly step: number
  }
  | {
    readonly type: 'chunk'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    readonly index: number
    readonly time: number
    readonly chunk: JsonValue
  }
  | {
    readonly type: 'end'
    readonly attemptId: LlmAttemptId
    readonly revision: number
    /** Number of chunk frames represented by this terminal marker. */
    readonly index: number
    readonly outcome:
      | {
        readonly kind: 'committed'
        readonly eventType: 'assistant/message' | 'assistant/attempt'
        readonly seq: number
      }
      | { readonly kind: 'abandoned' }
  }

/**
 * Durable transcript revert state folded by the Host over the complete log.
 *
 * A history page cut is message-aligned and does not pin `revert/state` or
 * `revert/file-*` markers, so a client that folds only its loaded window can
 * lose an armed boundary, a shadow range, or a pending file conflict. The Host
 * folds the full log and ships this baseline with every page and follow
 * snapshot; clients adopt it before folding later appends.
 */
export interface SessionRevertFold {
  /** Active revert boundary (user-message seq), or null when none is armed. */
  readonly fromSeq: number | null
  /** Half-open spans shadowed by user-origin revert commits, in commit order. */
  readonly shadowRanges: readonly SessionRevertShadowRange[]
  /** File-revert conflicts still awaiting operator resolution. */
  readonly conflicts: readonly RevertFileConflict[]
  /** File-revert outcomes by target path after resolutions on the live boundary. */
  readonly outcomes: Record<string, RevertFileOutcome>
  /**
   * Revert-iteration groups folded from `revert/iteration` markers and the
   * user-origin `surfaceOp.startSeq` fallback. The client combines this
   * durable baseline with later live markers, so every attached client's
   * ◀ x/y ▶ data refreshes from the event stream.
   */
  readonly iterations: readonly SessionIterationEdge[]
  /** Inclusive log seq the fold covers; client folds only later events itself. */
  readonly asOfSeq: number
}

/** One contiguous backwards page of a Session log. */
export interface SessionPage {
  readonly records: readonly SessionHistoryRecord[]
  readonly hasMore: boolean
  readonly revert: SessionRevertFold
}

/** Complete opening window followed by ordered durable events and opted-in assistant frames. */
export type SessionFollowFrame =
  | {
    readonly type: 'snapshot'
    readonly header: SessionWireHeader
    readonly cursor: number
    readonly records: readonly SessionHistoryRecord[]
    readonly hasMore: boolean
    readonly revert: SessionRevertFold
    readonly projections: SessionProjectionBaseline
    readonly assistantStream?: SessionAssistantStreamBaseline
    /** Present when this read repaired the log or opened a read-only valid prefix. */
    readonly repairNotice?: SessionRepairNoticeWire
    /**
     * Present exactly when this opening continues a Client-held window.
     * Echoes the request's `afterSeq`; `cursor` is the new tail and `records`
     * is the inclusive range `(resumedFromSeq, cursor]`.
     */
    readonly resumedFromSeq?: SessionSeqCursor
  }
  | SessionEventEntry
  | { readonly type: 'assistant-stream'; readonly frame: SessionAssistantStreamFrame }

/** One mechanical rewrite recorded by a load-time repair. */
export interface SessionRepairChangeWire {
  readonly seq: number
  readonly type: string
  readonly action: string
  readonly from?: readonly number[]
  readonly to?: readonly number[]
}

/** Wire view of one load-time repair or read-only prefix receipt. */
export interface SessionRepairNoticeWire {
  /** Backup of the original bytes, or the original path for a read-only prefix open. */
  readonly backupPath: string
  /** Mechanical rewrites that made the log loadable, when any. */
  readonly changes?: readonly SessionRepairChangeWire[]
  /** Set when unknown damage forced a read-only valid-prefix open. */
  readonly truncatedAt?: { readonly seq: number; readonly reason?: string }
}

/** Complete live control baseline emitted once per control stream generation. */
export interface SessionControlBaseline {
  readonly projections: Readonly<Record<SessionId, SessionProjectionBaseline>>
}

/**
 * Projection changes caused by one committed Session event; the Host emits one
 * update per event that changed at least one client-visible projection view.
 */
export interface SessionProjectionUpdate {
  readonly sessionId: SessionId
  /** Seq of the committed event that caused every listed change. */
  readonly seq: number
  /**
   * One entry per client-visible key whose view the event changed, in
   * registration order without duplicate keys, with the key's new value as
   * `val`. A key absent from `changes` is unchanged; unlike a baseline, absence
   * does not mean an absent capability.
   */
  readonly changes: readonly { readonly key: string; readonly val: SessionProjectionValue }[]
}

/** Host-wide live state stream. Each generation starts with exactly one baseline. */
export type SessionControlFrame =
  | { readonly type: 'baseline'; readonly value: SessionControlBaseline }
  | ({ readonly type: 'projection' } & SessionProjectionUpdate)

/** One pending live-Agent inbox item, preserving placement and content order. */
export interface SessionQueuedItem {
  readonly id: MessageId
  readonly placement: 'queued' | 'steering' | 'context'
  readonly rpcId?: SessionRequestId
  readonly content: readonly JsonValue[]
}

/** State-owned classification of pending forwarded Remote events. */
export type SessionPendingInput = 'approval' | 'question' | 'other'

/** Passive Session state; a missing live Agent has no readable queue. */
export interface SessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly SessionQueuedItem[] | null
  /**
   * Pending Remote requests sampled when this state was read. A pending change alone does not
   * trigger `observeState`; `wait` refreshes on its own interval.
   */
  readonly pendingInput: readonly SessionPendingInput[]
}

/** Session identity for a passive state read or subscription. */
export interface SessionStateRequest {
  readonly sessionId: SessionId
}

/** Wait bounds and assistant output window; timeout omission uses the fixed 30-second default. */
export interface SessionWaitRequest extends SessionStateRequest {
  readonly timeoutMs?: number
  /** Exclusive output cursor; omission includes all available assistant records. */
  readonly afterSeq?: number
  /** Positive assistant-record limit; omission uses the history message budget. */
  readonly maxMessages?: number
}

/** Assistant messages after afterSeq through the stopping state's cursor, newest first. */
export interface SessionWaitOutput {
  readonly records: readonly SessionHistoryRecord[]
  /** More eligible assistant messages exist in the selected interval. */
  readonly truncated: boolean
}

/** A stopping condition, the last complete passive state and its bounded assistant output. */
export interface SessionWaitValue {
  readonly reason: 'idle' | 'input-required' | 'timeout'
  readonly state: SessionState
  readonly output: SessionWaitOutput
}

/**
 * One `session.events` page (or its deprecated `page` alias) with its inclusive cut:
 * the supplied `throughSeq`, otherwise the log end it was read at.
 */
export interface SessionEventsPage extends SessionPage {
  readonly cursor: number
}

/** Address for a passive event subscription. */
export interface SessionObserveEventRequest {
  readonly address: SessionAddress
}

/** Readiness confirms subscription only; event continuity starts with the first delivered event. */
export type SessionEventFrame =
  | { readonly type: 'ready' }
  | SessionEventEntry

/** Projection changes caused by one committed event of the observed Session. */
export type SessionProjectionChange = { readonly type: 'projection' } & Omit<SessionProjectionUpdate, 'sessionId'>

/** Subscription readiness without a baseline, followed by one change frame per committed event. */
export type SessionProjectionFrame =
  | { readonly type: 'ready' }
  | SessionProjectionChange

/** Outcome carried by the forwarded `api-session/context-fold` event. */
export interface ContextFoldSignal {
  /** Compaction identity shared with the transcript card. */
  compactionId: string
  /**
   * `finished` = Keeper/summariser produced the fold; `failed` = every Keeper
   * link failed and the deterministic floor landed; `timed-out` = the hold
   * timer landed the deterministic floor while the Keeper was still running;
   * `late-upgrade` = a late Keeper result replaced an already applied
   * deterministic fold in place.
   */
  status: 'finished' | 'failed' | 'timed-out' | 'late-upgrade'
  /** Fold tier when the engine reported one (`Keeper`, `mixed`, `deterministic`). */
  tier?: 'Keeper' | 'deterministic' | 'mixed'
  /** Provider that answered (finished) or the first failing seat (failed). */
  provider?: string
  model?: string
  /** Provider-equivalent tokens before the fold. */
  tokensBefore?: number
  /** Provider-equivalent tokens after the fold. */
  tokensAfter?: number
  /** Failure reason when every Keeper link failed. */
  reason?: string
}

/** Signal carried by the forwarded `api-session/quota-park` event. */
export interface SessionQuotaParkSignal {
  /** Whether the request entered a quota wait or ended one. */
  phase: 'parked' | 'resumed'
  /** Provider route whose quota reset is targeted. */
  provider: string
  /** Model whose quota reset is targeted. */
  model: string
  /** Epoch milliseconds of the reset. */
  resetAt: number
  /** Header or body field that supplied the reset time. */
  source: string
  /** Provider quota window length in minutes, when the failure reported it. */
  windowMinutes?: number
  /** Open turn of the parked request. */
  turn: number
  /** Open step of the parked request. */
  step: number
  /** When `resumed`, whether the timer fired or the wait was cancelled. */
  outcome?: 'reset' | 'cancelled'
  /** When `resumed`, epoch milliseconds at which the wait ended. */
  resumedAt?: number
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A Session became visible or its Agent was created or disposed.
     * Consumers upsert the summary and replace its current running and availability state.
     * @mode emit
     * @param summary - current list row for the Session.
     */
    'api-session/added'(summary: SessionSummary): void
    /**
     * A Session left the live Host registry.
     * @mode emit
     * @param sessionId - removed Session identity.
     */
    'api-session/removed'(sessionId: SessionId): void
    /**
     * One Agent changed running state.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param running - whether the Agent is running.
     */
    'api-session/status'(sessionId: SessionId, running: boolean): void
    /**
     * One user-authored durable message advanced Session list activity.
     * @mode emit
     * @param sessionId - addressed Session identity.
     * @param updatedAt - durable message time used for list ordering.
     */
    'api-session/activity'(sessionId: SessionId, updatedAt: number): void
    /**
     * One Agent failed outside a durable turn position.
     * @mode emit
     * @param sessionId - Agent and Session identity.
     * @param message - user-safe failure chain.
     */
    'api-session/error'(sessionId: SessionId, message: string): void
    /**
     * One Session turn ended while this Host served it.
     * @mode emit
     * @param sessionId - Session identity whose turn ended.
     * @param turn - durable turn number that ended.
     * @param outcome - completed when the turn finished normally, failed when it ended with an error, stopped when it was cancelled.
     */
    'api-session/turn-end'(sessionId: SessionId, turn: number, outcome: 'completed' | 'failed' | 'stopped'): void
    /**
     * One context fold finished or failed while this Host served the Session.
     * @mode emit
     * @param sessionId - Session identity whose history folded.
     * @param fold - durable fold outcome, route, token movement and failure reason.
     */
    'api-session/context-fold'(sessionId: SessionId, fold: ContextFoldSignal): void
    /**
     * One request parked on or resumed from a deterministic quota reset.
     * @mode emit
     * @param sessionId - Session identity the wait belongs to.
     * @param signal - parked/resumed phase, route, and reset instant.
     */
    'api-session/quota-park'(sessionId: SessionId, signal: SessionQuotaParkSignal): void
    /**
     * One operator context-repair append committed under Agent maintenance.
     * Fired synchronously before the repair durability barrier. This is
     * optional process-local coordination, not a Session event. The current
     * keeper does not need it: repair continuity reads the authoritative active
     * keeper surface.
     * @mode emit
     * @param event - committed repair identity and exact replacement text.
     */
    'session/context-repair/committed'(event: SessionContextRepairCommittedEvent): void
  }
}

/** JSON-compatible projection value accepted by list consumers. */
export type SessionProjectionValue = JsonValue

/** Application metadata returned by the serving desktop for one file. */
export type SessionWorkspacePathApplication = NativeFileApplication
