/**
 * Typed thin wrappers over the Enpoi Host's public Remote API.
 *
 * Every call here is one the Web UI makes: the Session Controller
 * (`session/*`), the Settings Controller (`settings/*`), the agent-preset
 * registry (`agentPresets/*`), the user-questions seam (`userQuestions/*`)
 * and the job controller (`job/*`). Shapes are declared structurally so the
 * backend stays inside its boundary (node builtins + `ws` only) and never
 * imports an `@deepseek-ai/*` package.
 *
 * Wire form: a unary call is `POST /api/<endpoint>` with
 * `{ type:'client-request', rpcId, method, payload:{ args:{...} } }`; a stream
 * opens one logical stream on `/api/remote.mux` with `payload:{ args:{...} }`.
 * Argument names are the generated Remote FaceModel's names (`request`,
 * `sessionId`, `agentId`, `key`, `knownRevision`, …).
 * @module enpoi/host
 */

import type { EnpoiClient } from './client.js'
import { readWorkspaceBaseline } from './workspaces.js'
import {
  CATALOG_VISIBILITY_ARTIFACT,
  documentCatalogVisibility,
  parseCatalogVisibility,
  type CatalogVisibilityDecision,
} from '../shared/modelVisibility.js'

/** One Session row from `session/list` (only the fields the adapter reads). */
export interface WireSessionSummary {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly parentSessionId?: string
  readonly origin?: 'subagent'
  readonly cwd?: string
  readonly agentPreset?: string
  readonly workspaceId?: string
  readonly workspaceTitle?: string
  /** Peer devices whose agents prompted this Session (list-row attribution). */
  readonly peerParticipants?: readonly string[]
  readonly projections?: {
    readonly kind?: 'cached' | 'sequenced'
    readonly asOfSeq?: number
    readonly values?: Record<string, unknown>
  }
}

export interface WireSessionListValue {
  readonly items: readonly WireSessionSummary[]
  readonly nextCursor?: string
}

/** One adapter-owned reasoning tier. */
export interface WireModelEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface WireModelReasoning {
  readonly efforts: readonly WireModelEffort[]
  readonly defaultEffort?: string
}

/** One model row inside a provider group. */
export interface WireModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly reasoning?: WireModelReasoning
  readonly badge?: unknown
}

export interface WireModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly WireModelCatalogModel[]
}

/** Complete selection a Session runs (optionally through a chain group). */
export interface WireModelSelection {
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
}

export interface WireModelCatalog {
  readonly default: WireModelSelection
  readonly routableProviders?: readonly string[]
  readonly groups: readonly WireModelProviderGroup[]
  readonly failures?: readonly { readonly id: string; readonly name: string; readonly message: string }[]
}

/** Durable model-selection projection state. */
export interface WireModelSelectionState {
  readonly lastUsed: WireModelSelection | null
  readonly pending: WireModelSelection | null
}

export interface WireSessionState {
  readonly cursor: number
  readonly active: boolean
  readonly running: boolean
  readonly queue: readonly {
    readonly id: string
    readonly placement: 'queued' | 'steering' | 'context'
    readonly rpcId?: string
    readonly content: readonly unknown[]
  }[] | null
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[]
}

export interface WirePendingApproval {
  readonly askId: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly since: number
}

export interface WireExecutionState {
  readonly latch: 'running' | 'waiting_approval' | 'waiting_subagents' | 'idle'
  readonly since: number
  readonly source?: string
  readonly activeDescendants?: number
  readonly pendingAsks?: readonly (
    | { readonly kind: 'approval'; readonly askId: string; readonly toolName: string; readonly callId?: string; readonly reason?: string; readonly since: number }
    | { readonly kind: 'question'; readonly askId: string; readonly questions: readonly WireQuestionItem[]; readonly since: number }
  )[]
  readonly lastTurnEnd?: { readonly turn: number; readonly reason: string }
  readonly model?: WireModelSelection
}

export interface WireQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface WireQuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly WireQuestionOption[]
  readonly multiSelect?: boolean
  readonly intent?: { readonly kind?: string; readonly approve?: string; readonly reject?: string; readonly always?: string }
}

export interface WireDigestSubagent {
  readonly childSessionId: string
  readonly mode: 'one-shot' | 'continuable' | 'unknown' | 'external'
  readonly quiet: boolean
  readonly status: 'running' | 'idle' | 'inactive'
  readonly queryPreview?: string
}

export interface WireDigest {
  readonly sessionId: string
  readonly state: WireExecutionState
  readonly model?: WireModelSelection
  readonly subagentTree: readonly WireDigestSubagent[]
}

export interface WirePresetRow {
  readonly id: string
  readonly isDefault: boolean
  readonly name?: string
  readonly description?: string
  readonly broken?: string
}

export interface WirePresetRoster {
  readonly presets: readonly WirePresetRow[]
}

export interface WireJobView {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
  readonly output: { readonly total: number; readonly earliest: number; readonly spillPaths?: readonly string[] }
}

/** One model-group row parsed from the `modelChains.resolved` artifact. */
export interface ModelGroupRow {
  readonly id: string
  readonly label: string
  readonly links: readonly WireModelSelection[]
  readonly members: readonly WireModelSelection[]
  readonly disabled: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** One unary call with the exact argument object the Remote expects. */
async function rpc<T>(client: EnpoiClient, endpoint: string, args: Record<string, unknown>): Promise<T> {
  return await client.rpc(endpoint, args) as T
}

// ── session/* ────────────────────────────────────────────────────────────

/** Largest page the Host serves. */
const SESSION_PAGE_ROWS = 500
/** Bound on one catalog walk (20,000 rows), so a faulty cursor cannot loop. */
const SESSION_PAGE_LIMIT = 40

export async function listSessions(client: EnpoiClient, limit = 100, cursor?: string, rootsOnly = false): Promise<WireSessionListValue> {
  return await rpc<WireSessionListValue>(client, 'session/list', {
    request: { limit, ...(cursor === undefined ? {} : { cursor }), ...(rootsOnly ? { rootsOnly: true } : {}) },
  })
}

/**
 * Walk the Session catalog newest first, one page at a time. A caller that
 * found its row stops early by leaving the loop.
 * @param client - connected Host client.
 * @param rootsOnly - skip subagent runs; a Host without the filter returns them too.
 * @yields the rows of each page.
 */
export async function* sessionPages(client: EnpoiClient, rootsOnly = false): AsyncGenerator<readonly WireSessionSummary[]> {
  let cursor: string | undefined
  for (let page = 0; page < SESSION_PAGE_LIMIT; page += 1) {
    const value = await listSessions(client, SESSION_PAGE_ROWS, cursor, rootsOnly)
    yield value?.items ?? []
    cursor = value?.nextCursor
    if (cursor === undefined || cursor === '') return
  }
}

export async function createSession(client: EnpoiClient, cwd: string): Promise<{ sessionId: string; agentPreset?: string }> {
  return await rpc(client, 'session/create', { request: { cwd } })
}

export async function renameSession(client: EnpoiClient, sessionId: string, title: string): Promise<{ title: string; seq: number }> {
  return await rpc(client, 'session/rename', { request: { sessionId, title } })
}

export async function forkSession(client: EnpoiClient, sessionId: string, atSeq?: number): Promise<{ sessionId: string }> {
  return await rpc(client, 'session/fork', { request: { sessionId, ...(atSeq === undefined ? {} : { atSeq }) } })
}

/** Session title from one list row's durable projection. */
function sessionTitle(row: WireSessionSummary): string | undefined {
  const value = row.projections?.values?.['title']
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Web's fork title increment: `Title` → `Title (1)`, existing number +1. */
export function incrementedForkTitle(title: string, taken: ReadonlySet<string>): string {
  const increment = (value: string): string => {
    const ascii = /^(.*?)\((\d+)\)$/u.exec(value)
    if (ascii?.[1] !== undefined && ascii[2] !== undefined) return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
    const fullWidth = /^(.*?)（(\d+)）$/u.exec(value)
    if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
    return `${value} (1)`
  }
  let next = increment(title)
  while (taken.has(next)) next = increment(next)
  return next
}

/**
 * Fork one Session and apply the same title suffix the Web sidebar uses
 * (`increaseTitle`): `Title (1)`, skipping numbers already in use. A title
 * read/rename failure never fails the fork itself.
 */
export async function forkSessionWithTitle(client: EnpoiClient, sessionId: string, atSeq?: number): Promise<{ sessionId: string }> {
  const result = await forkSession(client, sessionId, atSeq)
  try {
    const rows: WireSessionSummary[] = []
    for await (const page of sessionPages(client, true)) rows.push(...page)
    const source = rows.find(row => String(row.sessionId) === sessionId)
    const sourceTitle = source === undefined ? undefined : sessionTitle(source)
    if (sourceTitle !== undefined) {
      const taken = new Set(rows.flatMap(row => {
        const title = sessionTitle(row)
        return title === undefined ? [] : [title]
      }))
      await renameSession(client, result.sessionId, incrementedForkTitle(sourceTitle, taken))
    }
  } catch {
    // The fork is already durable; a cosmetic rename must not undo it.
  }
  return result
}

export async function deleteSession(client: EnpoiClient, sessionId: string): Promise<unknown> {
  return await rpc(client, 'session/delete', { request: { sessionId } })
}

/**
 * Archive one Session from the Workspace grouping surfaces (the Web sidebar
 * row action). Unlike `session/delete` the durable log is kept, so the row can
 * be restored with {@link unarchiveSession}.
 */
export async function archiveSession(client: EnpoiClient, sessionId: string, stopActivity = true): Promise<unknown> {
  return await rpc(client, 'workspace/archiveSession', { request: { sessionId, ...(stopActivity ? { stopActivity: true } : {}) } })
}

/** Restore one archived Session to the grouping surfaces. */
export async function unarchiveSession(client: EnpoiClient, sessionId: string): Promise<unknown> {
  return await rpc(client, 'workspace/unarchiveSession', { request: { sessionId } })
}

/** Display-only move of one Session under another Workspace (the Web row menu). */
export async function moveSession(client: EnpoiClient, sessionId: string, targetWorkspaceId: string): Promise<unknown> {
  return await rpc(client, 'workspace/moveSession', { request: { sessionId, targetWorkspaceId } })
}

/** The complete archived Session id set (the `workspace/list` baseline half). */
export async function listArchivedSessions(client: EnpoiClient): Promise<readonly string[]> {
  try {
    return (await readWorkspaceBaseline(client)).archivedSessionIds
  } catch {
    return []
  }
}

// ── messageFeedback/* ────────────────────────────────────────────────────

/** One durable per-message feedback value (the Web thumbs). */
export interface WireMessageFeedbackItem {
  readonly messageId: string
  readonly rating: 'positive' | 'negative'
  readonly note?: string
  readonly version?: string
}

/** Current feedback values for one Session, in creation order. */
export async function listMessageFeedback(client: EnpoiClient, sessionId: string): Promise<readonly WireMessageFeedbackItem[]> {
  const value = await rpc<{ items?: unknown }>(client, 'messageFeedback/list', { request: { sessionId } })
  return Array.isArray(value.items) ? value.items as WireMessageFeedbackItem[] : []
}

/** Create or replace feedback for one assistant message. */
export async function putMessageFeedback(
  client: EnpoiClient,
  request: {
    readonly sessionId: string
    readonly messageId: string
    readonly rating: 'positive' | 'negative'
    readonly note?: string
    readonly ifVersion: string | null
  },
): Promise<{ item?: WireMessageFeedbackItem }> {
  return await rpc<{ item?: WireMessageFeedbackItem }>(client, 'messageFeedback/put', { request })
}

/** Remove feedback for one assistant message. */
export async function deleteMessageFeedback(client: EnpoiClient, sessionId: string, messageId: string, ifVersion: string): Promise<unknown> {
  return await rpc(client, 'messageFeedback/delete', { request: { sessionId, messageId, ifVersion } })
}

export async function promptSession(
  client: EnpoiClient,
  request: {
    readonly requestId: string
    readonly sessionId: string
    readonly mode: 'queue' | 'steer'
    readonly content: readonly (
      | { readonly type: 'text'; readonly text: string }
      | { readonly type: 'file'; readonly receiptId: string }
    )[]
    readonly clientTimeZone?: string
  },
): Promise<{ accepted: true }> {
  return await rpc(client, 'session/prompt', { request })
}

export async function cancelSession(client: EnpoiClient, sessionId: string, intent: 'stop-all' | 'detach'): Promise<unknown> {
  return await rpc(client, 'session/cancel', { request: { sessionId, intent } })
}

export async function updateQueue(
  client: EnpoiClient,
  sessionId: string,
  itemId: string,
  action: { readonly kind: 'edit'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] } | { readonly kind: 'remove' } | { readonly kind: 'steer' } | { readonly kind: 'wake' },
): Promise<unknown> {
  return await rpc(client, 'session/updateQueue', { request: { sessionId, itemId, action } })
}

export async function readState(client: EnpoiClient, sessionId: string): Promise<WireSessionState> {
  return await rpc<WireSessionState>(client, 'session/state', { request: { sessionId } })
}

export async function readExecutionState(client: EnpoiClient, sessionId: string): Promise<WireExecutionState> {
  return await rpc<WireExecutionState>(client, 'session/executionState', { request: { sessionId } })
}

export async function readDigest(client: EnpoiClient, sessionId: string, recentTools = 10): Promise<WireDigest> {
  return await rpc<WireDigest>(client, 'session/digest', { request: { sessionId, recentTools } })
}

export async function readModelCatalog(client: EnpoiClient): Promise<WireModelCatalog> {
  return await rpc<WireModelCatalog>(client, 'session/modelCatalog', {})
}

export async function selectModel(client: EnpoiClient, request: {
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly chain?: string
  readonly reasoningEffort?: string
  readonly persistDefault?: boolean
}): Promise<{ selected: WireModelSelection }> {
  return await rpc(client, 'session/selectModel', { request })
}

export async function readProjections(client: EnpoiClient, sessionId: string): Promise<{ kind: string; asOfSeq?: number; values?: Record<string, unknown> } | null> {
  return await rpc(client, 'session/projections', { request: { sessionId } })
}

export async function readEvents(
  client: EnpoiClient,
  sessionId: string,
  maxMessages = 200,
  throughSeq?: number,
  parentSessionId?: string,
  beforeSeq?: number,
): Promise<{ records?: readonly { type?: string; event?: unknown }[]; cursor?: number; hasMore?: boolean }> {
  return await rpc(client, 'session/events', {
    request: {
      address: parentSessionId === undefined
        ? { kind: 'session', sessionId }
        : { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' },
      maxMessages,
      ...(throughSeq === undefined ? {} : { throughSeq }),
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    },
  })
}

// ── settings/* ───────────────────────────────────────────────────────────

export async function describeArtifact(
  client: EnpoiClient,
  key: string,
  knownRevision?: number,
): Promise<{ revision: number; changed?: boolean; value?: unknown } | undefined> {
  return await rpc(client, 'settings/describeArtifact', {
    key,
    ...(knownRevision === undefined ? {} : { knownRevision }),
  })
}

/**
 * The Host's resolved catalogue visibility, the same map the Web picker reads:
 * the `catalogRules.resolved` artifact (manual pins, hide rules and gating
 * already resolved by `enpoi-catalog-rules`), with the legacy document
 * (`enpoi-orchestration.catalogRules.resolved`) as the fallback for hosts
 * without the artifact channel. `undefined` means the Host answered none —
 * callers must treat that as default-visible, never as "hide everything".
 */
export async function readCatalogVisibility(
  client: EnpoiClient,
  knownRevision?: number,
): Promise<{ revision: number; changed?: boolean; value?: Map<string, CatalogVisibilityDecision> } | undefined> {
  try {
    const artifact = await describeArtifact(client, CATALOG_VISIBILITY_ARTIFACT, knownRevision)
    if (artifact !== undefined) {
      // A revision-aware read that did not move carries no payload: the
      // caller keeps its cached map instead of clearing every hidden route.
      if (artifact.changed === false) return { revision: artifact.revision, changed: false }
      return {
        revision: artifact.revision,
        ...(artifact.changed === undefined ? {} : { changed: artifact.changed }),
        value: artifact.value === undefined ? new Map() : parseCatalogVisibility(artifact.value),
      }
    }
  } catch { /* no artifact channel: fall through to the document */ }
  try {
    const namespace = await rpc<{ value?: unknown; user?: unknown }>(client, 'settings/describeNamespace', { ns: 'enpoi-orchestration' })
    const legacy = documentCatalogVisibility(namespace?.value) ?? documentCatalogVisibility(namespace?.user)
    return legacy === undefined ? undefined : { revision: -1, value: parseCatalogVisibility(legacy) }
  } catch {
    return undefined
  }
}

/** Validate the `modelChains.resolved` artifact into group rows. */
export function parseModelGroups(value: unknown): ModelGroupRow[] {
  const entries: Array<[string, unknown]> = asArray(value) !== undefined
    ? (asArray(value) ?? []).map((group, index) => [asString(asRecord(group)?.['id']) ?? String(index), group])
    : Object.entries(asRecord(value) ?? {})
  const rows: ModelGroupRow[] = []
  for (const [key, entry] of entries) {
    const group = asRecord(entry)
    if (group === undefined) continue
    const id = asString(group['id']) ?? key
    if (id === '') continue
    rows.push({
      id,
      label: asString(group['label']) ?? id,
      links: parseLinks(group['links']),
      members: parseLinks(group['members']),
      disabled: group['disabled'] === true,
    })
  }
  return rows
}

function parseLinks(value: unknown): WireModelSelection[] {
  const out: WireModelSelection[] = []
  for (const entry of asArray(value) ?? []) {
    const record = asRecord(entry)
    if (record === undefined) continue
    const provider = asString(record['provider'])
    const model = asString(record['model'])
    if (provider === undefined || model === undefined) continue
    const chain = asString(record['chain'])
    const reasoningEffort = asString(record['reasoningEffort'])
    out.push({ provider, model, ...(chain === undefined ? {} : { chain }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
  }
  return out
}

// ── agentPresets/* ────────────────────────────────────────────────────────

export async function listPresets(client: EnpoiClient): Promise<WirePresetRoster> {
  return await rpc<WirePresetRoster>(client, 'agentPresets/list', {})
}

export async function selectPreset(client: EnpoiClient, sessionId: string, agentPreset: string): Promise<string> {
  return await rpc<string>(client, 'agentPresets/select', { agentId: sessionId, agentPreset })
}

// ── commands/* ───────────────────────────────────────────────────────────

/** Execute one slash command against the session (the Web's PlanChip path). */
export async function executeCommand(client: EnpoiClient, sessionId: string, line: string): Promise<unknown> {
  return await rpc(client, 'commands/execute', { agentId: sessionId, line, submittedAttachments: [] })
}

// ── fileUploads/* ────────────────────────────────────────────────────────

/** One durable staged file receipt (the Web composer's upload path). */
export interface WireFileUpload {
  readonly receiptId: string
  readonly file: { readonly attachmentId: string; readonly name: string; readonly bytes: number }
}

/** Persist one encoded file under the session's Agent scope. */
export async function uploadFile(client: EnpoiClient, sessionId: string, data: string, name?: string): Promise<WireFileUpload> {
  return await rpc<WireFileUpload>(client, 'fileUploads/upload', {
    agentId: sessionId,
    request: { data, ...(name === undefined ? {} : { name }) },
  })
}

// ── userQuestions/* ──────────────────────────────────────────────────────

export async function answerQuestion(
  client: EnpoiClient,
  sessionId: string,
  callId: string,
  answer: { readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[] },
): Promise<boolean> {
  return await rpc<boolean>(client, 'userQuestions/answer', { agentId: sessionId, callId, answer })
}

// ── subagents/* ──────────────────────────────────────────────────────────

export async function interruptSubagent(client: EnpoiClient, childSessionId: string): Promise<{ interrupted?: boolean }> {
  return await rpc(client, 'subagents/interruptByUser', { childSessionId })
}

// ── job/* ────────────────────────────────────────────────────────────────

export async function killJob(client: EnpoiClient, sessionId: string, jobId: string): Promise<{ outcome: 'requested' | 'already-finished' }> {
  return await rpc(client, 'job/kill', { request: { sessionId, jobId } })
}

// ── sideChat/* ───────────────────────────────────────────────────────────

/** One side-chat turn as the Host's `sideChat/threads` returns it. */
export interface WireSideChatTurn {
  readonly question: string
  readonly answer?: string
  readonly provider?: string
  readonly model?: string
  readonly asOfSeq: number
  readonly asOf: number
  readonly truncated: boolean
  readonly error?: string
  readonly errorCode?: string
  readonly time: number
  readonly running: boolean
}

/** One in-memory side-chat thread as the Host's `sideChat/threads` returns it. */
export interface WireSideChatThread {
  readonly threadId: string
  readonly sessionId: string
  readonly question: string
  readonly answer?: string
  readonly provider?: string
  readonly model?: string
  readonly asOfSeq: number
  readonly asOf: number
  readonly running: boolean
  readonly truncated: boolean
  readonly error?: string
  readonly errorCode?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly turns: readonly WireSideChatTurn[]
}

/** One side-chat answer as the Host's `sideChat/ask` returns it. */
export interface WireSideChatAnswer {
  readonly threadId: string
  readonly answer: string
  readonly provider: string
  readonly model: string
  readonly asOfSeq: number
  readonly asOf: number
  readonly running: boolean
  readonly truncated: boolean
}

/** Ask the Host's side-chat service, continuing or starting a thread. */
export async function sideChatAsk(client: EnpoiClient, request: {
  readonly sessionId: string
  readonly question: string
  readonly threadId?: string
  readonly newThreadId?: string
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
}): Promise<WireSideChatAnswer> {
  return await rpc<WireSideChatAnswer>(client, 'sideChat/ask', { request })
}

/** List the Host's in-memory side-chat threads for one session. */
export async function sideChatThreads(client: EnpoiClient, sessionId: string): Promise<readonly WireSideChatThread[]> {
  return await rpc<readonly WireSideChatThread[]>(client, 'sideChat/threads', { request: { sessionId } })
}

/** Read the Host's configured side-chat default route. */
export async function sideChatDefaultRoute(client: EnpoiClient): Promise<string> {
  const namespace = await rpc<{ value?: unknown }>(client, 'settings/describeNamespace', { ns: 'side-chat' })
  const route = asString(asRecord(namespace?.value)?.['defaultRoute'])?.trim() ?? ''
  return route === '' ? 'free' : route
}

/** Stop one running side-chat thread. */
export async function sideChatStop(client: EnpoiClient, threadId: string): Promise<boolean> {
  return await rpc<boolean>(client, 'sideChat/stop', { request: { threadId } })
}

/** Stop and remove one side-chat thread. */
export async function sideChatClose(client: EnpoiClient, threadId: string): Promise<boolean> {
  return await rpc<boolean>(client, 'sideChat/close', { request: { threadId } })
}
