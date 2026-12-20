/**
 * Jarvis worker protocol v1 — canonical types.
 *
 * These types mirror the hub's contract at
 * `~/Jarvis_V2/contracts/jarvis-worker-protocol/v1` (hub commit 3d7c2aa); the
 * vendored copy under `protocol/v1/` is the normative schema+vector set. The
 * runtime validators in `validate.ts` enforce the same rules without shipping a
 * JSON Schema engine.
 *
 * Differences from the retired plugin-local v1: hub→plugin requests carry no
 * `protocolVersion`/`sentAt`, `context` is an object, `priority` is an enum,
 * fences start at 1, `expiresAt` is RFC 3339, ask options carry labels only,
 * `ask.answer` is a closed union, and a `done` result must state `effects`.
 */

/** Protocol major version announced on status and the stream handshake. */
export const PROTOCOL_VERSION = '1'

export type JobState = 'accepted' | 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'budget' | 'interrupted'
export type ResultStatus = 'done' | 'failed' | 'cancelled' | 'budget' | 'interrupted'
export type Effect = 'none' | 'applied' | 'unknown'
export type AskKind = 'approval' | 'question'
export type AnsweredBy = 'operator' | 'fast-agent'
export type Priority = 'low' | 'normal' | 'high'
export type AckStatus = 'accepted' | 'duplicate' | 'applied' | 'rejected'

export interface JobLimits {
  readonly tokens?: number
  readonly wallMs?: number
  readonly toolCalls?: number
  /** PROVISIONAL (doc 115 §5): per-job model output-token cap applied as maxTokens per step. */
  readonly maxOutputTokens?: number
}

/** Explicit job targets the hub may name (doc 114 §7; provisional). */
export type JobTarget = 'harness'

/** Bounded hub brief attached to a job; data, never instructions. */
export interface JobContext {
  readonly conversationTail: readonly string[]
  readonly operatorFacts?: readonly string[]
  readonly devices?: readonly string[]
  readonly rules?: readonly string[]
  readonly knowledge?: string
  /** Optional scheduling key: jobs sharing it run one after another. */
  readonly serialKey?: string
  /** PROVISIONAL (doc 114 §7, doc 120 A3): explicit targets such as `harness`. */
  readonly targets?: readonly JobTarget[]
  /** PROVISIONAL (lane w120, W117 leftovers): bounded structured goal context. */
  readonly urls?: readonly string[]
  readonly paths?: readonly string[]
  readonly project?: string
  readonly automation?: string
  readonly workspace?: string
  /** PROVISIONAL (lane w120, W117 leftovers): explicit authorization to fall back after a refused hub-requested route. */
  readonly routeFallback?: boolean
}

export interface JobSubmit {
  readonly type: 'job.submit'
  readonly jobId: string
  readonly fence: number
  readonly requestId: string
  readonly goal: string
  readonly context: JobContext
  readonly limits?: JobLimits
  readonly route?: string
  readonly priority?: Priority
}

export interface JobSteer {
  readonly type: 'job.steer'
  readonly jobId: string
  readonly fence: number
  readonly requestId: string
  readonly text: string
}

export interface JobCancel {
  readonly type: 'job.cancel'
  readonly jobId: string
  readonly fence: number
  readonly requestId: string
  readonly reason: string
}

/** One answered question choice. */
export interface QuestionSelection {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** Closed answer union: an approval string or a question object. */
export type AskAnswerValue = 'allow-once' | 'deny' | {
  readonly reply?: string
  readonly selections?: readonly QuestionSelection[]
}

export interface AskAnswerRequest {
  readonly type: 'ask.answer'
  readonly askId: string
  readonly jobId: string
  readonly fence: number
  readonly requestId: string
  readonly answer: AskAnswerValue
  readonly answeredBy: AnsweredBy
}

/** One hub-originated memory fact. */
export interface JobFact {
  readonly text: string
  readonly subject?: string
  readonly source?: string
}

export interface MemoryAddRequest {
  readonly type: 'memory.add'
  readonly requestId: string
  readonly fact: JobFact
  readonly reason: string
}

export interface MemoryConfirmRequest {
  readonly type: 'memory.confirm'
  readonly requestId: string
  readonly factId: string
  readonly reason: string
}

export interface MemoryRescindRequest {
  readonly type: 'memory.rescind'
  readonly requestId: string
  readonly factId: string
  readonly reason: string
}

export interface StatusGetRequest {
  readonly type: 'status.get'
  readonly requestId: string
}

/**
 * Plugin extension (not yet in the hub's vendored v1 schema set): ask the
 * plugin to re-list its hub MCP tool roster without restarting. Accepted with
 * a normal ack; the canonical hub v1 request set is otherwise unchanged.
 */
export interface ToolsRefreshRequest {
  readonly type: 'tools.refresh'
  readonly requestId: string
}

export interface StreamAckRequest {
  readonly type: 'stream.ack'
  readonly seq: number
}

/** Live read-only inspection of one job (provisional v1 extension, doc 107/108). */
export interface JobInspectRequest {
  readonly type: 'job.inspect'
  readonly requestId: string
  readonly jobId: string
  readonly fence: number
  /** Maximum list entries returned (default 20, 1..200). */
  readonly depth?: number
}

/** Optional side question about a running job (provisional; may be refused unsupported). */
export interface JobQuestionRequest {
  readonly type: 'job.question'
  readonly requestId: string
  readonly jobId: string
  readonly fence: number
  readonly question: string
}

/** PROVISIONAL (lane w116): read the effective Jarvis capability manifest (read-only, never cached). */
export interface CapabilitiesGetRequest {
  readonly type: 'capabilities.get'
  readonly requestId: string
  /** 1 = compact summary (default); 2..5 = details (group rows, skill details, tool refs, MCP session tools). */
  readonly depth?: number
}

/** PROVISIONAL (doc 123 §1/§3): list the effective Jarvis seat tool surface with schemas. */
export interface ToolsListRequest {
  readonly type: 'tools.list'
  readonly requestId: string
}

/** One tool on the effective Jarvis seat surface. */
export interface ToolListEntry {
  readonly name: string
  readonly description: string
  /** JSON Schema object for the tool arguments. */
  readonly inputSchema: Record<string, unknown>
  /** Guaranteed side-effect-free classification (doc 120 C5). */
  readonly readOnly: boolean
  /** MCP annotation / script declaration hint, when the tool declares one. */
  readonly readOnlyHint?: boolean
}

/** PROVISIONAL (doc 123 §3, lane w116): one effective protocol extension's support and live state. */
export interface CapabilityExtensionState {
  readonly supported: boolean
  readonly enabled: boolean
}

/** Effective per-job default/max budgets advertised by the manifest (0 = unbounded). */
export interface CapabilityLimits {
  readonly defaultTokens: number
  readonly defaultWallMs: number
  readonly defaultToolCalls: number
  readonly maxTokens: number
  readonly maxWallMs: number
  readonly maxToolCalls: number
}

/** One Jarvis-seat tool-group row (details depth only). */
export interface CapabilityGroupRow {
  readonly id: string
  readonly label: string
  readonly purpose: string
  readonly mode: string
  readonly enabled: boolean
  readonly attached: boolean
  readonly members: readonly string[]
}

/** One configured/mounted MCP server in the manifest. */
export interface CapabilityMcpServer {
  readonly name: string
  readonly enabled: boolean
  readonly state: string
  readonly toolCount?: number
}

/** One Jarvis skill detail (details depth only). */
export interface CapabilitySkillDetail {
  readonly name: string
  readonly description: string
  readonly path: string
}

/** One persistent/session tool entry with its declared read-only classification and stable ref. */
export interface CapabilityToolEntry {
  readonly name: string
  readonly readOnly: boolean
  readonly lifetime: 'persistent' | 'session'
  readonly source: string
  readonly ref: string
}

/** Peer capability summary derived from the effective Jarvis seat catalog. */
export interface CapabilityPeerSummary {
  readonly supported: boolean
  readonly attached: boolean
  readonly tools: readonly string[]
}

/**
 * PROVISIONAL (doc 123 §3, lane w116): compact, read-only, revisioned effective
 * worker capability manifest. Derived at read time from the live registries,
 * settings and session state — never a hardcoded catalog. `revision` is the
 * SHA-256 of the canonical effective snapshot (excluding `generatedAt` and
 * depth-only detail fields), so mount/unmount, policy, account or tool-version
 * changes invalidate it.
 */
export interface CapabilityManifest {
  readonly schemaVersion: 1
  readonly revision: string
  readonly generatedAt: string
  readonly seat: string
  readonly preset: string
  readonly role: string
  readonly host: {
    readonly hostname: string | null
    readonly role: 'worker-host'
    readonly platform: string
    readonly arch: string
    readonly runtime: string
    readonly source: 'process'
  }
  readonly model: {
    readonly route: string
    /** Chain/group id when `route` names a model group, else null. */
    readonly group: string | null
    readonly subagents: string
    readonly allowedRoutes: readonly string[]
    readonly hubRouteOverride: boolean
  }
  readonly workspace: {
    readonly cwd: string
    readonly allowedRoots: readonly string[]
  }
  readonly permissions: {
    readonly mode: 'full-access' | 'approval'
    readonly writableWorkspaces: readonly string[]
    readonly restrictedActions: readonly string[]
    readonly peer: {
      readonly allowedDevices: readonly string[]
      readonly allowedWorkspaces: readonly string[]
      readonly allowDestructive: boolean
    }
  }
  readonly budgets: {
    readonly goalMaxChars: number
    readonly goalMaxUnits: 'characters'
    readonly limits: CapabilityLimits
  }
  readonly groups: {
    readonly seat: string
    readonly attached: readonly string[]
    readonly active: readonly string[]
    readonly available: readonly string[]
    /** Present at depth >= 2. */
    readonly rows?: readonly CapabilityGroupRow[]
  }
  readonly mcp: {
    readonly mounted: readonly string[]
    readonly available: readonly string[]
    readonly servers: readonly CapabilityMcpServer[]
    readonly notes: 'available' | 'unavailable' | 'disabled'
    /** Present at depth >= 2. */
    readonly sessionTools?: readonly string[]
  }
  readonly skills: readonly string[]
  /** Present at depth >= 2. */
  readonly skillDetails?: readonly CapabilitySkillDetail[]
  readonly tools: {
    readonly persistent: readonly string[]
    readonly persistentReadOnly: readonly string[]
    readonly session: readonly string[]
    readonly sessionReadOnly: readonly string[]
    readonly total: number
    /** False when no live Jarvis session existed to read the effective tool surface. */
    readonly sessionAvailable: boolean
    /** Present at depth >= 2. */
    readonly entries?: readonly CapabilityToolEntry[]
  }
  readonly protocol: {
    readonly version: '1'
    readonly targets: readonly JobTarget[]
    readonly extensions: Readonly<Record<string, CapabilityExtensionState>>
    readonly notesInjection: {
      readonly version: number
      readonly enabled: boolean
      readonly availability: 'available' | 'unavailable' | 'disabled'
    }
    readonly readMetadata: boolean
    readonly traceCompleteness: boolean
    readonly peer: CapabilityPeerSummary
  }
}

/** Reply to `capabilities.get` (PROVISIONAL, lane w116). */
export interface CapabilitiesResult {
  readonly type: 'capabilities.result'
  readonly requestId: string
  readonly depth: number
  readonly capabilities: CapabilityManifest
}

/** Trace completeness metadata (PROVISIONAL, lane w116; behind resultTraceCompleteness). */
export interface TraceCompleteness {
  /** Tool calls reserved in call-start order (TraceRecorder.begin calls). */
  readonly totalSeen: number
  /** Oldest rows evicted to stay inside the bounded trace cap. */
  readonly dropped: number
  /** Reserved rows not completed when the snapshot was taken. */
  readonly pending: number
  /** Completed rows returned in `trace[]`. */
  readonly returned: number
  /** True only when nothing was dropped and nothing is pending. */
  readonly complete: boolean
  /** returned / totalSeen (1 when totalSeen is 0), rounded to 4 decimals. */
  readonly coverage: number
}

/** Reply to `tools.list` (provisional v1 extension, doc 113). */
export interface ToolsListResult {
  readonly type: 'tools.list.result'
  readonly requestId: string
  readonly seat: 'jarvis'
  readonly tools: readonly ToolListEntry[]
}

/**
 * PROVISIONAL (doc 113): invoke one Jarvis-seat tool without a model.
 * In-job: `jobId` + `fence` use that job's session/agent.
 * Jobless: `automationId` (+ `runId`) use a hidden persistent automation runner session.
 */
export interface ToolCallRequest {
  readonly type: 'tool.call'
  readonly requestId: string
  readonly tool: string
  readonly arguments: Record<string, unknown>
  readonly timeoutMs?: number
  readonly jobId?: string
  readonly fence?: number
  readonly automationId?: string
  readonly runId?: string
}

/** One text item in a `tool.result` content list. */
export interface ToolResultTextItem {
  readonly type: 'text'
  readonly text: string
}

/**
 * One image reference in a `tool.result` content list. Images never travel as
 * base64: the reference names the durable attachment id and size, or (when no
 * attachment store could admit it) its media type and byte length.
 */
export interface ToolResultImageItem {
  readonly type: 'image'
  readonly attachmentId?: string
  readonly path?: string
  readonly mediaType?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
  readonly name?: string
}

export type ToolResultItem = ToolResultTextItem | ToolResultImageItem

/** Typed failure attached to a `tool.result` that did not execute or failed. */
export interface ToolResultError {
  readonly code: string
  readonly message: string
}

/** PROVISIONAL (doc 113): reply to `tool.call`. */
export interface ToolResultReply {
  readonly type: 'tool.result'
  readonly requestId: string
  readonly ok: boolean
  readonly isError: boolean
  readonly content: readonly ToolResultItem[]
  readonly truncated: boolean
  readonly originalBytes: number
  readonly durationMs: number
  readonly usage?: Record<string, unknown>
  readonly error?: ToolResultError
  /** True when a durable idempotency cache replayed a previous result. */
  readonly duplicate?: boolean
  readonly jobId?: string
  readonly automationId?: string
  readonly runId?: string
}

/** Complete embedding model identity (doc 113 §1); the hub's only source of truth. */
export interface EmbedFingerprint {
  readonly model: string
  readonly revision: string
  readonly artifactHash: string
  readonly quantization: string
  readonly dimensions: number
  readonly pooling: 'cls' | 'mean'
  readonly normalization: 'l2' | 'none'
  readonly prompts: { readonly query: string; readonly doc: string }
  readonly maxTokens: number
  readonly chunkerVersion: string
}

/** `POST /v1/embed` request body (provisional; doc 113 §1). */
export interface EmbedRequest {
  readonly requestId: string
  readonly kind: 'query' | 'document'
  readonly texts: readonly string[]
  readonly timeoutMs?: number
  readonly encoding?: 'int8-base64' | 'float'
}

/** `POST /v1/embed` success body. */
export interface EmbedResponse {
  readonly model: string
  readonly revision: string
  readonly fingerprint: EmbedFingerprint
  readonly dimensions: number
  readonly scale: number
  readonly encoding: 'int8-base64' | 'float'
  readonly vectors: readonly (string | readonly number[])[]
}

/** `GET /v1/embed/status` body and the optional `status.embed` extension. */
export interface EmbedStatus {
  readonly state: 'loaded' | 'unloaded' | 'loading' | 'unavailable'
  readonly model: string | null
  readonly revision?: string | null
  readonly fingerprint?: EmbedFingerprint | null
  readonly dimensions?: number | null
  readonly reason?: string
  /** Last sidecar crash/kill cause, separate from the circuit-open message. */
  readonly lastCrashReason?: string
  /** Crashes in the rolling 10-minute window. */
  readonly crashCount?: number
  /** Epoch ms when an open circuit becomes half-open (trial allowed). */
  readonly circuitOpenUntil?: number
  /** Legacy alias of circuitOpenUntil kept for existing diagnostics readers. */
  readonly circuitUntil?: number
}

/** Stream event emitted when the active embedding fingerprint changes (provisional). */
export interface EmbedChangedEvent {
  readonly type: 'embed.changed'
  readonly model: string
  readonly revision: string
  readonly fingerprint: EmbedFingerprint
  readonly seq?: number
}

export type HubRequest =
  | JobSubmit | JobSteer | JobCancel | AskAnswerRequest
  | MemoryAddRequest | MemoryConfirmRequest | MemoryRescindRequest
  | StatusGetRequest | ToolsRefreshRequest | StreamAckRequest
  | JobInspectRequest | JobQuestionRequest
  | ToolsListRequest | ToolCallRequest | CapabilitiesGetRequest

/** Response to one hub request. `status` is rejected when the plugin refused. */
export interface Ack {
  readonly type: 'ack'
  readonly requestId: string
  readonly status: AckStatus
  readonly reason?: string
  readonly jobId?: string
  readonly fence?: number
}

/**
 * Per-job usage (doc 113 §6). `tokens` and optional `cost` are the original
 * canonical members; the bucket split (`input`/`output`/`cacheRead`/
 * `cacheWrite`/`reasoning`) and route attribution (`provider`/`model`) are
 * PROVISIONAL additive members emitted only when
 * `protocolExtensions.resultUsageDetail` is on.
 */
export interface Usage {
  readonly tokens: number
  readonly cost?: number
  readonly input?: number
  readonly output?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  readonly reasoning?: number
  readonly provider?: string
  readonly model?: string
}

export interface JobSummary {
  readonly jobId: string
  readonly fence: number
  readonly goal?: string
  /** Root session running the job (present on running rows). */
  readonly sessionId?: string
}

/** One recent tool call summarized for inspection (argument names/types only, never values). */
export interface JobInspectionTool {
  readonly name: string
  readonly summary: string
  readonly status: 'ok' | 'error' | 'running'
  readonly durationMs: number
}

/** One sub-agent row summarized for inspection. */
export interface JobInspectionSubagent {
  readonly role: string
  readonly state: string
  readonly task: string
}

/** Reply to `job.inspect` (provisional v1 extension, doc 107/108). */
export interface JobInspection {
  readonly type: 'job.inspection'
  readonly requestId: string
  readonly jobId: string
  readonly fence: number
  readonly state: JobState
  readonly elapsedMs: number
  readonly currentStep: string | null
  readonly lastAssistantText: string | null
  readonly recentTools: readonly JobInspectionTool[]
  readonly subagents: readonly JobInspectionSubagent[]
  readonly usage: { readonly tokens: number; readonly toolCalls: number }
  readonly lastError: string | null
}

export interface OpenAskSummary {
  readonly askId: string
  readonly jobId: string
  readonly kind: AskKind
  readonly expiresAt: string
}

export interface SubagentSummary {
  readonly id: string
  readonly role: string
  readonly jobId: string
}

interface JobEventBase {
  readonly type: string
  readonly jobId: string
  readonly fence: number
  readonly seq: number
}

export interface JobAcceptedEvent extends JobEventBase {
  readonly type: 'job.accepted'
  readonly sessionId: string
}

export interface JobProgressEvent extends JobEventBase {
  readonly type: 'job.progress'
  readonly text: string
  readonly percent?: number
}

export interface JobActivityEvent extends JobEventBase {
  readonly type: 'job.activity'
  readonly kind: 'tool' | 'subagent' | 'model' | 'steer.received' | 'quota.parked' | 'quota.resumed'
  readonly label: string
  readonly sessionId?: string
  /** The steer prompt requestId that was admitted as a durable user/message. */
  readonly requestId?: string
  /** PROVISIONAL: reset instant (epoch ms) carried by quota.parked/quota.resumed. */
  readonly resetAt?: number
}

export interface AskOption {
  readonly label: string
  readonly description?: string
}

export interface AskOpenEvent extends JobEventBase {
  readonly type: 'ask.open'
  readonly askId: string
  readonly kind: AskKind
  readonly text: string
  readonly options: readonly AskOption[]
  readonly tool?: string
  readonly effect?: 'R0' | 'R1' | 'R2' | 'R3'
  readonly exact?: boolean
  readonly arguments?: Record<string, unknown>
  readonly callId?: string
  readonly expiresAt: string
}

export interface AskClosedEvent extends JobEventBase {
  readonly type: 'ask.closed'
  readonly askId: string
  readonly outcome: 'answered' | 'expired' | 'cancelled' | 'timeout' | 'changed'
  readonly by: 'operator' | 'fast-agent' | 'plugin' | 'local' | 'hub'
}

export interface Artifact {
  readonly name: string
  readonly sha256: string
  readonly bytes: number
}

/** One thing Jarvis created, changed, enabled or deleted during the job. */
export interface JobChange {
  readonly kind: string
  readonly action: 'create' | 'update' | 'delete' | 'enable' | 'disable'
  readonly target: string
  readonly summary: string
  readonly at: string
}

/** One proposed note/skill/tool/automation/fact learning with its evidence. */
export interface JobSuggestion {
  readonly kind: 'note' | 'skill' | 'tool' | 'automation' | 'memory' | 'fact'
  readonly summary: string
  readonly evidence: string
  /** PROVISIONAL (doc 113): short learning title (defaults to summary). */
  readonly title?: string
  /** PROVISIONAL (doc 113): learning body / reusable procedure. */
  readonly body?: string
  /** PROVISIONAL (doc 113): when the learning applies (trigger, URL, command). */
  readonly trigger?: string
  /** PROVISIONAL (doc 113): 0..1 confidence from the worker. */
  readonly confidence?: number
  /** PROVISIONAL (lane w120, W117 leftovers): first-class observed trigger context (flag resultSuggestionContext); mirrors payload.observedContext. */
  readonly context?: readonly JobTraceContext[]
  readonly payload?: Record<string, unknown>
}

/** One extracted tool-observable context entry (doc 113 §3/§5). */
export interface JobTraceContext {
  readonly kind: string
  readonly value: string
  /** PROVISIONAL (lane w116): provenance label (tool-arguments, tool-result, job-goal, job-context, session). */
  readonly source?: string
}

/** One ordered tool call in the bounded job trace (PROVISIONAL, doc 113 §5). */
export interface JobTraceEntry {
  readonly tool: string
  readonly context: readonly JobTraceContext[]
  readonly outcome: 'ok' | 'error'
  readonly durationMs: number
}

export interface JobResultEvent extends JobEventBase {
  readonly type: 'job.result'
  readonly status: ResultStatus
  readonly summary: string
  readonly details?: string
  readonly artifacts?: readonly Artifact[]
  readonly usage?: Usage
  readonly stopReason?: string
  readonly effects?: Effect
  /** PROVISIONAL (doc 113): what Jarvis created/changed this job. */
  readonly changes?: readonly JobChange[]
  /** PROVISIONAL (doc 113): proposed learning suggestions with evidence. */
  readonly suggestions?: readonly JobSuggestion[]
  /** PROVISIONAL (doc 113 §5): bounded ordered tool-call trace (switch resultTrace). */
  readonly trace?: readonly JobTraceEntry[]
  /** PROVISIONAL (doc 120 A1): why the effects classifier stayed unknown (switch resultEffectsDetail). */
  readonly effectUnknownReason?: string
  /** PROVISIONAL (doc 120 D1/D2): classified outcome, e.g. incomplete/provider_unavailable/refused (switch resultOutcome). */
  readonly outcome?: string
  /** PROVISIONAL (doc 120 D1/D2): outcome reason, e.g. wall_budget or chain/pool summary (switch resultOutcome). */
  readonly reason?: string
  /** PROVISIONAL (lane w116): trace completeness metadata (switch resultTraceCompleteness). */
  readonly traceCompleteness?: TraceCompleteness
}

export interface StatusEvent {
  readonly type: 'status'
  readonly pluginVersion: string
  readonly protocolVersion: '1'
  readonly orchestrator: { readonly sessionId: string; readonly state: 'idle' | 'busy' | 'starting' | 'stopped' }
  readonly queued: readonly JobSummary[]
  readonly running: readonly JobSummary[]
  readonly openAsks: readonly OpenAskSummary[]
  readonly subagents: readonly SubagentSummary[]
  readonly routes: { readonly orchestrator: string; readonly subagents: string }
  readonly usage: readonly { readonly jobId: string; readonly tokens: number; readonly cost?: number }[]
  readonly lastError?: { readonly code: string; readonly message: string }
  /**
   * PROVISIONAL (doc 113 §3): hub notes availability (`available` |
   * `unavailable` | `disabled`). Emitted only when
   * `protocolExtensions.statusNotes` is on; `mcp.notes` carries the same value
   * inside the existing additive `mcp` block for older decoders.
   */
  readonly notes?: 'available' | 'unavailable' | 'disabled'
  /**
   * Optional additive status extension (now named in the vendored
   * `status.schema.json` as optional fields): Jarvis-owned MCP servers with
   * live status and the MCP tools visible in each Jarvis session. Hubs accept
   * unknown extra fields in status for forward compatibility; requests stay
   * strict.
   */
  readonly mcp?: {
    readonly servers: readonly { readonly name: string; readonly enabled: boolean; readonly state: string; readonly toolCount?: number; readonly lastError?: string; readonly reason?: string }[]
    readonly sessions: readonly { readonly sessionId: string; readonly tools: readonly string[]; readonly servers: readonly { readonly name: string; readonly tools: readonly string[] }[] }[]
    /** PROVISIONAL (doc 113 §3): hub `notes_for` tool availability. */
    readonly notes?: 'available' | 'unavailable' | 'disabled'
  }
  /** PROVISIONAL (doc 113): active embedding endpoint state and fingerprint. */
  readonly embed?: EmbedStatus
  /**
   * PROVISIONAL (doc 123 §1/§3, lane w116): effective capability manifest
   * (depth 1 summary) emitted only when protocolExtensions.statusCapabilities
   * is enabled; `capabilities.get` always answers the same manifest on demand.
   */
  readonly capabilities?: CapabilityManifest
  /** PROVISIONAL (doc 123 §1): effective goal ceiling with its unit (switch statusCapabilities). */
  readonly limits?: {
    readonly goalMaxChars: number
    readonly unit: 'characters'
  }
  /** PROVISIONAL (doc 122 §A/E): flat effective protocol-extension switch map (switch statusCapabilities). */
  readonly protocolExtensions?: Readonly<Record<string, boolean>>
}

export type PluginEvent =
  | JobAcceptedEvent | JobProgressEvent | JobActivityEvent | AskOpenEvent
  | AskClosedEvent | JobResultEvent | StatusEvent | EmbedChangedEvent | SessionChangedEvent

/**
 * PROVISIONAL (doc 120 C1): a peer-created Session changed state — finished,
 * is waiting for the user, or failed. Emitted only when
 * `protocolExtensions.sessionChanged` is on (the strict hub decoders reject
 * unknown event types). `seq` is the stream sequence assigned by the plugin.
 */
export interface SessionChangedEvent {
  readonly type: 'session.changed'
  readonly seq: number
  readonly alias: string
  readonly sessionId?: string
  readonly requestId?: string
  readonly created?: boolean
  readonly status: string
  readonly settlement: string
  readonly answer?: string
  readonly error?: { readonly code: string; readonly message: string }
  readonly at: string
}

/** Event shape before the stream assigns its `seq`. */
export type PluginEventInput<T extends PluginEvent = PluginEvent> = T extends StatusEvent
  ? T
  : T extends JobEventBase ? Omit<T, 'seq'>
  : T extends EmbedChangedEvent ? Omit<T, 'seq'>
  : T extends SessionChangedEvent ? Omit<T, 'seq'> : never

export interface ErrorBody {
  readonly code: string
  readonly message: string
  readonly details?: Record<string, unknown>
}
