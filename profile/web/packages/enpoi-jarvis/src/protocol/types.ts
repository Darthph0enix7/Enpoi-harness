/**
 * Jarvis worker protocol v1 — typed messages.
 *
 * These types mirror `protocol/v1/schema/*.schema.json`. The schemas are the
 * normative external contract; {@link parseRequest} enforces the same rules at
 * runtime without shipping a JSON Schema engine.
 */

export const PROTOCOL_VERSION = '1'

export type JobState = 'accepted' | 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'budget' | 'interrupted'
export type ResultStatus = 'done' | 'failed' | 'cancelled' | 'budget' | 'interrupted'
export type AskKind = 'approval' | 'question'
export type AnsweredBy = 'operator' | 'fast-agent'

export interface JobLimits {
  readonly tokens?: number
  readonly wallMs?: number
  readonly toolCalls?: number
}

export interface JobSubmit {
  readonly type: 'job.submit'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly jobId: string
  readonly fence: number
  readonly goal: string
  readonly context?: string
  readonly limits?: JobLimits
  readonly route?: string
  readonly priority?: number
  readonly sentAt?: number
}

export interface JobSteer {
  readonly type: 'job.steer'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly jobId: string
  readonly fence: number
  readonly text: string
  readonly sentAt?: number
}

export interface JobCancel {
  readonly type: 'job.cancel'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly jobId: string
  readonly fence: number
  readonly reason?: string
  readonly sentAt?: number
}

export interface QuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

export type AskAnswerValue = 'allow-once' | 'deny' | { readonly answers: readonly QuestionAnswerItem[] }

export interface AskAnswerRequest {
  readonly type: 'ask.answer'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly askId: string
  readonly jobId: string
  readonly fence: number
  readonly answer: AskAnswerValue
  readonly answeredBy: AnsweredBy
  readonly sentAt?: number
}

export interface MemoryAddRequest {
  readonly type: 'memory.add'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly fact: string
  readonly category?: string
  readonly tags?: string
  readonly reason?: string
  readonly sentAt?: number
}

export interface MemoryConfirmRequest {
  readonly type: 'memory.confirm'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly factId: string
  readonly reason?: string
  readonly sentAt?: number
}

export interface MemoryRescindRequest {
  readonly type: 'memory.rescind'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly factId: string
  readonly reason?: string
  readonly sentAt?: number
}

export interface StatusGetRequest {
  readonly type: 'status.get'
  readonly protocolVersion: '1'
  readonly requestId: string
  readonly sentAt?: number
}

export interface StreamAckRequest {
  readonly type: 'stream.ack'
  readonly protocolVersion: '1'
  readonly requestId?: string
  readonly ackSeq: number
  readonly sentAt?: number
}

export type HubRequest =
  | JobSubmit | JobSteer | JobCancel | AskAnswerRequest
  | MemoryAddRequest | MemoryConfirmRequest | MemoryRescindRequest
  | StatusGetRequest | StreamAckRequest

export interface Usage {
  readonly tokens: number
  readonly cost?: number
}

export interface JobSummary {
  readonly jobId: string
  readonly fence: number
  readonly state: JobState
  readonly usage?: number
  readonly startedAt?: number
}

export interface OpenAskSummary {
  readonly askId: string
  readonly jobId: string
  readonly kind: AskKind
  readonly openedAt: number
  readonly expiresAt: number
}

interface EventBase {
  readonly type: string
  readonly protocolVersion: '1'
  readonly seq: number
  readonly occurredAt?: number
}

export interface JobAcceptedEvent extends EventBase {
  readonly type: 'job.accepted'
  readonly jobId: string
  readonly fence: number
  readonly sessionId: string
}

export interface JobProgressEvent extends EventBase {
  readonly type: 'job.progress'
  readonly jobId: string
  readonly fence: number
  readonly text: string
  readonly percent?: number
}

export interface JobActivityEvent extends EventBase {
  readonly type: 'job.activity'
  readonly jobId: string
  readonly fence: number
  readonly kind: 'tool' | 'subagent' | 'model'
  readonly label: string
  readonly sessionId?: string
}

export interface AskOpenEvent extends EventBase {
  readonly type: 'ask.open'
  readonly askId: string
  readonly jobId: string
  readonly fence: number
  readonly kind: AskKind
  readonly text: string
  readonly options?: readonly { readonly id: string; readonly label: string }[]
  readonly tool?: string
  readonly effect?: string
  readonly expiresAt: number
}

export interface AskClosedEvent extends EventBase {
  readonly type: 'ask.closed'
  readonly askId: string
  readonly jobId: string
  readonly fence: number
  readonly outcome: 'allow-once' | 'deny' | 'answered' | 'timeout' | 'expired' | 'cancelled'
  readonly by: 'operator' | 'fast-agent' | 'local' | 'timeout' | 'cancel'
}

export interface JobResultEvent extends EventBase {
  readonly type: 'job.result'
  readonly jobId: string
  readonly fence: number
  readonly status: ResultStatus
  readonly summary: string
  readonly details?: string
  readonly artifacts?: readonly { readonly name: string; readonly sha256: string; readonly bytes: number }[]
  readonly usage?: Usage
  readonly stopReason?: string
}

export interface StatusEvent extends EventBase {
  readonly type: 'status'
  readonly pluginVersion: string
  readonly orchestrator: { readonly sessionId: string | null; readonly state: 'idle' | 'running' | 'waiting_approval' | 'waiting_subagents' | 'missing' }
  readonly queued: readonly JobSummary[]
  readonly running: readonly JobSummary[]
  readonly openAsks: readonly OpenAskSummary[]
  readonly activeSubagents: number
  readonly routes: { readonly orchestrator: string | null; readonly subagents: string | null }
  readonly usage: Usage
  readonly lastError: string | null
}

export type PluginEvent =
  | JobAcceptedEvent | JobProgressEvent | JobActivityEvent | AskOpenEvent
  | AskClosedEvent | JobResultEvent | StatusEvent

export type PluginEventInput<T extends PluginEvent = PluginEvent> = T extends PluginEvent
  ? Omit<T, 'protocolVersion' | 'seq' | 'occurredAt'> & { readonly occurredAt?: number }
  : never

export interface ErrorBody {
  readonly code: string
  readonly message: string
  readonly details?: Record<string, unknown>
}

export type RpcResult = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: ErrorBody }
