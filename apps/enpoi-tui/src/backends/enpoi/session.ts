/**
 * One live Enpoi Host session as an `AgentSession`.
 *
 * History is read once from the durable journal (`session/events`), then a
 * follow stream resumes from that cursor so a reattach never replays a prompt
 * twice. Host waterfalls (approvals, user questions) are answered only when
 * the user decides; the TUI never answers on its own. Closing this process
 * disposes the view only — the Host owns every turn.
 *
 * The same Host Remote calls the Web UI makes drive the optional surfaces:
 * `session/modelCatalog` + `selectModel` + the `modelSelection` projection
 * (models/effort), `agentPresets/*` (agent switch), `userQuestions/answer`
 * (questions), `job/*` (background jobs), `session/executionState` + `digest`
 * (latch, sub-agent tree) and `session/rename`/`fork`.
 * @module enpoi/session
 */

import type {
  AgentEvent,
  AgentEventMeta,
  PendingItem,
  PermissionOptionView,
  PermissionRequestView,
  QuestionRequestView,
} from '../../agent/events.js'
import type {
  EffortOption,
  ModelOption,
  ModelRef,
  ModelSwitchOutcome,
  PermissionDecision,
  QuestionAnswers,
  SessionAdminActions,
  SessionCapabilities,
  StagedAttachmentView,
  SubagentTranscriptPage,
  SubagentTranscriptWindow,
} from '../../agent/capabilities.js'
import type { AgentInput, AgentSession, AgentSessionStatus, CancelCause, CancelReceipt, SubmitPlacement } from '../../agent/session.js'
import type { AgentSessionRef } from '../../agent/refs.js'
import type { EnpoiClient } from './client.js'
import * as host from './host.js'
import { approvalOptions, questionView, translateJournalEvent, translateStreamFrame } from './translate.js'
import { isCatalogHidden, type CatalogVisibilityDecision } from '../shared/modelVisibility.js'
import { readWorkspaceEntries } from './workspaces.js'
import { peerApprovalsStore } from '../../adapter/peer-approvals.js'
import {
  currentRefOf,
  displayModelOf,
  groupSelection,
  representativeSelection,
  resolveModelRef,
  sameSelection,
  selectionEventProvider,
  withDefaultChain as adoptDefaultChain,
  withReasoningEffort,
} from './modelSelection.js'

/** Fields one Enpoi session is opened with. */
export interface EnpoiSessionOptions {
  readonly client: EnpoiClient
  readonly sessionId: string
  readonly cwd: string
  /** Durable parent of a subagent-origin Session; required by the Host address. */
  readonly parentSessionId?: string
  /**
   * Preset the Host reported when it created this session (session/create
   * returns it). Seeding it here makes the footer chip show the Host default
   * immediately, before any projection/event arrives.
   */
  readonly agentPreset?: string
}

type Listener = (batch: readonly AgentEvent[], meta: AgentEventMeta) => void

const SYNC: AgentEventMeta = { replay: false, wake: 'sync' }
const FRAME: AgentEventMeta = { replay: false, wake: 'frame' }
const QUIET: AgentEventMeta = { replay: false, wake: 'none' }
const CATALOG_TTL_MS = 30_000
const PRESET_TTL_MS = 60_000
const POLL_MS = 2_500
const DIGEST_EVERY = 2
/**
 * Cold-start catalog settle budget. The Host builds its model catalog and the
 * resolved `modelChains.resolved` artifact lazily at boot: the first read can
 * land before the keyless route has listed its models, so a picker opened
 * immediately after boot would paint a single default row with no groups and
 * then visibly change on the next open. Wave 10 tried ten 250 ms re-reads and
 * still returned a thin catalogue when the keyless route needed longer than
 * ~0.5 s; Wave 11 keeps reading for a real budget and only stops early once
 * the catalogue is definitively paintable (a non-thin set whose default chain
 * has resolved). A Host that does not mount the catalog endpoint at all stops
 * after a stable miss instead of waiting the full budget.
 */
const CATALOG_SETTLE_BUDGET_MS = 15_000
const CATALOG_SETTLE_DELAY_MS = 200

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Address form the Host accepts: a child session needs its durable parent. */
type WireAddress =
  | { kind: 'session'; sessionId: string }
  | { kind: 'subagent'; parentSessionId: string; childSessionId: string; mode: 'unknown' }

function address(sessionId: string, parentSessionId?: string): WireAddress {
  return parentSessionId === undefined
    ? { kind: 'session', sessionId }
    : { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }
}

/** Text of a queue item's content blocks. */
function queueText(content: readonly unknown[]): string {
  return content.map(block => asString(asRecord(block)?.['text']) ?? '').join('').trim()
}

/** One pending inbox item from `session/state`. */
type QueueItem = NonNullable<host.WireSessionState['queue']>[number]

/** One pending approval parked from a Host waterfall. */
interface PendingApproval {
  readonly clientId: string
  readonly requestId: string
  readonly view: PermissionRequestView
}

/** One pending question parked from a waterfall or the userQuestions projection. */
interface PendingQuestion {
  readonly requestId: string
  readonly callId?: string
  readonly clientId?: string
  /** Session that raised the ask; a foreign (global popup) ask differs from the bound one. */
  readonly sessionId?: string
  readonly viaWaterfall: boolean
  readonly questions: readonly host.WireQuestionItem[]
  readonly view: QuestionRequestView
}

/**
 * A missing session is a normal reattach outcome (the local last-session
 * marker outlived the Host's store, or a Host was reinstalled): the launchpad
 * should open fresh, not paint a red transport error over the first screen.
 * Other transport failures still surface.
 */
function isMissingSessionError(error: unknown): boolean {
  // The RPC carrier preserves the Host's stable code (`session/not-found`);
  // the message scan remains only for errors that lost it.
  const code = (error as { readonly code?: unknown } | null)?.code
  if (typeof code === 'string' && (code === 'http/404' || /not[-_]?found$/iu.test(code))) return true
  const message = error instanceof Error ? error.message : String(error)
  return /\bHTTP 404\b|\b404\b|no such session|session not found|unknown session/iu.test(message)
}

/** Build one live session bound to an already-connected Host client. */
export function createEnpoiSession(options: EnpoiSessionOptions): AgentSession {
  const { client, sessionId, cwd, parentSessionId } = options
  peerApprovalsStore.bindClient(client)
  const ref: AgentSessionRef = { backendId: 'enpoi', sessionId }
  let status: AgentSessionStatus = 'idle'
  let started = false
  let disposed = false
  let lastSeq = 0
  let historyCursor = 0
  let historyEvents: AgentEvent[] | undefined
  let historyPromise: Promise<readonly AgentEvent[]> | undefined
  let lastRevision = -1
  let followId: string | undefined
  let eventsId: string | undefined
  let projectionsId: string | undefined
  let stateId: string | undefined
  let jobsId: string | undefined
  let clientId: string | undefined
  let pollTimer: NodeJS.Timeout | undefined
  let pollTick = 0
  const listeners = new Set<Listener>()
  const backlog: AgentEvent[][] = []
  const pendingApprovals = new Map<string, PendingApproval>()
  const pendingQuestions = new Map<string, PendingQuestion>()

  // Model / effort / preset / groups / context state.
  let modelCatalog: host.WireModelCatalog | undefined
  let catalogAt = 0
  let catalogLoading: Promise<void> | undefined
  let modelVisibility: Map<string, CatalogVisibilityDecision> | undefined
  let visibilityRevision: number | undefined
  let visibilityAt = 0
  let visibilityLoading: Promise<void> | undefined
  let modelGroups: host.ModelGroupRow[] = []
  let groupsRevision: number | undefined
  let groupsAt = 0
  let groupsLoading: Promise<void> | undefined
  let currentModel: host.WireModelSelection | undefined
  let currentEffort: string | undefined
  let currentPreset: string | undefined = options.agentPreset
  let presetRoster: host.WirePresetRow[] | undefined
  let presetAt = 0
  let presetLoading: Promise<void> | undefined
  let toolGroups: readonly string[] | null = null
  let planActive = false
  let planPending = false
  /** Staged Host upload receipts carried by the next admitted prompt. */
  const stagedAttachments = new Map<string, StagedAttachmentView & { receiptId: string }>()
  let attachmentSeq = 0
  let contextWindow: number | undefined
  let lastUsage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined

  // Pending queue mirror + job/subagent bookkeeping.
  let knownPending = new Map<string, PendingItem>()
  let lastQueueIds = new Set<string>()
  const submittedAt = new Map<string, number>()
  const knownJobs = new Map<string, string>()
  const knownSubagents = new Map<string, host.WireDigestSubagent['status']>()
  /** Session ids seen below this session (child asks are forwarded to the root). */
  const descendantIds = new Set<string>()

  /** The provider the channel displays. A chain selection keeps the real
   *  provider here; the chain row is made the picker's current row by listing
   *  the group member under that provider (see `catalogOptions`). */
  const channelProvider = (): string | undefined => currentModel?.provider

  const emit = (events: readonly AgentEvent[], batchMeta: AgentEventMeta = SYNC): void => {
    if (events.length === 0) return
    if (listeners.size === 0) {
      backlog.push([...events])
      return
    }
    for (const listener of [...listeners]) {
      try { listener(events, batchMeta) } catch { /* a projection fault must not kill the stream */ }
    }
  }

  const setStatus = (next: 'idle' | 'running' | 'requires-action' | 'disposed'): void => {
    if (status === next) return
    status = next
    emit([{ type: 'session.status', status: next }], QUIET)
  }

  /** Feed translated events through the session-state side effects, then emit. */
  const ingest = (events: readonly AgentEvent[], live: boolean): void => {
    const extra: AgentEvent[] = []
    for (const event of events) {
      switch (event.type) {
        case 'context.capacity':
          contextWindow = event.contextWindow
          break
        case 'assistant.message':
          if (event.usage !== undefined) {
            lastUsage = event.usage
            if (live) {
              extra.push({
                type: 'context.usage',
                used: (event.usage.input ?? 0) + (event.usage.output ?? 0),
                ...(contextWindow === undefined ? {} : { max: contextWindow }),
                categories: [
                  { name: 'input', tokens: event.usage.input ?? 0, kind: 'used' },
                  { name: 'output', tokens: event.usage.output ?? 0, kind: 'used' },
                ],
              })
            }
          }
          break
        case 'model.changed': {
          // An explicit `chain` (or null for a single-model selection) is the
          // durable route truth; an absent field keeps the current chain for a
          // legacy event that carried no chain information.
          const chain = event.chain === null
            ? undefined
            : (event.chain ?? currentModel?.chain)
          currentModel = {
            provider: event.provider ?? currentModel?.provider ?? '',
            model: event.model,
            ...(chain === undefined || chain === '' ? {} : { chain }),
          }
          break
        }
        case 'effort.changed':
          currentEffort = event.effort ?? undefined
          break
        case 'preset.selected':
          currentPreset = event.preset
          break
        case 'plan.mode':
          planActive = event.active
          planPending = event.pending === true
          break
        case 'task.start':
          knownJobs.set(event.taskId, 'running')
          break
        case 'task.end':
          // Store the wire vocabulary so `job/list` does not emit a second
          // terminal event for the same job (`stopped` vs `killed`).
          knownJobs.set(event.taskId, event.status === 'stopped' ? 'killed' : event.status)
          break
        case 'turn.start':
          if (live) claimAllPending()
          break
        default:
          break
      }
    }
    emit([...events, ...extra], live ? SYNC : { replay: true, wake: 'sync' })
  }

  async function loadHistory(): Promise<readonly AgentEvent[]> {
    const page = await host.readEvents(client, sessionId, 200, undefined, parentSessionId)
    const records = Array.isArray(page?.records) ? page.records : []
    const cursor = typeof page?.cursor === 'number' ? page.cursor : 0
    const events: AgentEvent[] = [{ type: 'session.ready', sessionId, cwd, model: '', provider: 'enpoi' }]
    for (const record of records) {
      const entry = record as { type?: string; event?: unknown }
      if (entry?.type === 'event') events.push(...translateJournalEvent(entry.event))
    }
    historyCursor = cursor
    lastSeq = Math.max(lastSeq, cursor)
    historyEvents = events
    return events
  }

  const history = (): Promise<readonly AgentEvent[]> => {
    if (historyEvents !== undefined) return Promise.resolve(historyEvents)
    if (historyPromise === undefined) {
      historyPromise = loadHistory().catch((error: unknown) => {
        historyPromise = undefined
        throw error
      })
    }
    return historyPromise
  }

  // ── projections ────────────────────────────────────────────────────────

  const applyProjection = (key: string, value: unknown): void => {
    switch (key) {
      case 'title': {
        const title = asString(value)
        if (title !== undefined && title !== '') emit([{ type: 'session.title', title, source: 'auto' }], QUIET)
        break
      }
      case 'modelSelection': {
        const state = asRecord(value)
        const next = asRecord(state?.['pending']) ?? asRecord(state?.['lastUsed'])
        if (next === undefined) break
        const chain = asString(next['chain'])
        const provider = asString(next['provider']) ?? ''
        const model = asString(next['model']) ?? ''
        // A group-only stored default may carry blank (or absent) provider and
        // model; only a row naming neither a route nor a group is unusable.
        if (provider === '' && model === '' && (chain === undefined || chain === '')) break
        const effort = asString(next['reasoningEffort'])
        const merged = withDefaultChain({ provider, model, ...(chain === undefined ? {} : { chain }), ...(effort === undefined ? {} : { reasoningEffort: effort }) })
        const changed = !sameSelection(currentModel, merged)
        currentModel = merged
        currentEffort = merged.reasoningEffort
        if (changed) emit([{ type: 'model.changed', model: displayModelOf(merged, modelGroups, currentModel.model), provider: selectionEventProvider(merged, channelProvider()), source: 'user' }], QUIET)
        emit([{ type: 'effort.changed', effort: currentEffort ?? null }], QUIET)
        // A chain selection shows the GROUP label (the Web's “Free” chip), but
        // the resolved group artifact is loaded lazily by the picker. On a
        // fresh session load it in the background and re-announce the model so
        // the footer switches from the raw chain id/member to “Free” without
        // opening /model first.
        ensureModelGroupLabel(merged.chain)
        break
      }
      case 'agentPreset': {
        const preset = asString(value) ?? undefined
        if (preset !== currentPreset) {
          currentPreset = preset
          if (preset !== undefined) emit([{ type: 'preset.current', preset }], QUIET)
        }
        break
      }
      case 'toolGroups': {
        const attached = asRecord(value)?.['attached']
        toolGroups = Array.isArray(attached) ? attached.filter((id): id is string => typeof id === 'string') : null
        break
      }
      case 'plan': {
        const state = asRecord(value)
        const active = state?.['active'] === true
        const pending = state?.['pending'] === true
        if (active !== planActive || pending !== planPending) {
          planActive = active
          planPending = pending
          emit([{ type: 'plan.mode', active, pending }], QUIET)
        }
        break
      }
      case 'todos': {
        if (Array.isArray(value)) emit([{ type: 'todo.write', items: value as Extract<AgentEvent, { type: 'todo.write' }>['items'] }], QUIET)
        break
      }
      case 'userQuestions':
        reconcileProjectionQuestions(value)
        break
      case 'permissions':
        // The Session projection is the live permission truth (the Web's
        // master-detail + the composer chip read the same values). Announce it
        // so screens re-read immediately instead of waiting for a poll.
        emit([{ type: 'settings.changed', namespace: 'permissions' }], QUIET)
        break
      default:
        break
    }
  }

  const onProjectionFrame = (value: unknown): void => {
    const frame = asRecord(value)
    if (frame === undefined) return
    if (frame['type'] === 'ready') return
    if (frame['type'] !== 'projection') return
    const changes = Array.isArray(frame['changes']) ? frame['changes'] : []
    for (const change of changes) {
      const record = asRecord(change)
      if (record === undefined) continue
      const key = asString(record['key'])
      if (key !== undefined) applyProjection(key, record['val'])
    }
  }

  // ── user-questions projection (reattach / continued asks) ──────────────

  const reconcileProjectionQuestions = (value: unknown): void => {
    const active = asRecord(value)?.['active']
    if (!Array.isArray(active)) return
    const seen = new Set<string>()
    for (const entry of active) {
      const record = asRecord(entry)
      if (record === undefined) continue
      const callId = asString(record['callId'])
      if (callId === undefined) continue
      seen.add(callId)
      const requestId = `projection:${callId}`
      if (pendingQuestions.has(requestId)) continue
      const questions = Array.isArray(record['questions']) ? record['questions'] as host.WireQuestionItem[] : []
      const view: QuestionRequestView = {
        requestId,
        callId,
        questions: questions.map(questionView),
      }
      pendingQuestions.set(requestId, { requestId, callId, viaWaterfall: false, questions, view })
      setStatus('requires-action')
      emit([{ type: 'question.request', request: view }], QUIET)
    }
    for (const [requestId, pending] of [...pendingQuestions]) {
      if (pending.viaWaterfall || pending.callId === undefined) continue
      if (seen.has(pending.callId)) continue
      pendingQuestions.delete(requestId)
      emit([{ type: 'question.settled', requestId }], QUIET)
    }
  }

  // ── follow / events ────────────────────────────────────────────────────

  const onFollowFrame = (value: unknown): void => {
    const frame = asRecord(value)
    if (frame === undefined) return
    if (frame['type'] === 'snapshot') {
      const cursor = typeof frame['cursor'] === 'number' ? frame['cursor'] : lastSeq
      const records = Array.isArray(frame['records']) ? frame['records'] : []
      const events: AgentEvent[] = []
      for (const record of records) {
        const entry = asRecord(record)
        if (entry?.['type'] !== 'event') continue
        const event = asRecord(entry['event'])
        const seq = typeof event?.['seq'] === 'number' ? event['seq'] : undefined
        if (seq !== undefined && seq <= lastSeq) continue
        events.push(...translateJournalEvent(entry['event']))
      }
      const projections = asRecord(frame['projections'])
      const values = asRecord(projections?.['values'])
      if (values !== undefined) {
        for (const [key, val] of Object.entries(values)) applyProjection(key, val)
      }
      lastSeq = Math.max(lastSeq, cursor)
      ingest(events, false)
      return
    }
    if (frame['type'] === 'event') {
      const event = asRecord(frame['event'])
      const seq = typeof event?.['seq'] === 'number' ? event['seq'] : undefined
      if (seq !== undefined) {
        if (seq <= lastSeq) return
        lastSeq = seq
      }
      ingest(translateJournalEvent(frame['event']), true)
      return
    }
    if (frame['type'] === 'assistant-stream') {
      const streamFrame = asRecord(frame['frame'])
      const revision = typeof streamFrame?.['revision'] === 'number' ? streamFrame['revision'] : undefined
      if (revision !== undefined) {
        if (revision <= lastRevision) return
        lastRevision = revision
      }
      emit(translateStreamFrame(frame['frame']), FRAME)
    }
  }

  const onEventFrame = (value: unknown): void => {
    const frame = asRecord(value)
    if (frame === undefined) return
    if (frame['type'] === 'ready') {
      // A reconnect reopens the event stream; catch up host-wide peer approvals.
      void peerApprovalsStore.refresh()
      if (typeof frame['clientId'] === 'string') {
        clientId = frame['clientId']
        // Declare this TUI as an answer Client for every Session, including a
        // launchpad with no Session open: the Host then replays asks the peer
        // registry parked before this window connected, and every later
        // frame-wide approval/question reaches it. First answer still wins.
        void client.rpc('$events/subscribe', { clientId, all: true }).catch(() => undefined)
      }
      return
    }
    if (frame['type'] === 'emit') {
      const args = Array.isArray(frame['args']) ? frame['args'] : []
      if (frame['event'] === 'api-session/status' && args[0] === sessionId) {
        setStatus(args[1] === true ? 'running' : 'idle')
      } else if (frame['event'] === 'agent-preset/selected' && args[0] === sessionId && typeof args[1] === 'string') {
        // The durable journal frame is the one transcript marker; this live
        // emit only repaints the chip/preset picker.
        currentPreset = args[1]
        emit([{ type: 'preset.current', preset: args[1] }], QUIET)
      } else if (frame['event'] === 'settings/document-updated') {
        // The Host pushes this on every settings write (the Web subscribes to
        // the same event). Screens re-read live values instead of polling.
        emit([{ type: 'settings.changed', namespace: typeof args[0] === 'string' ? args[0] : '' }], QUIET)
        // The model catalog/group artifacts live in settings too.
        if (args[0] === 'enpoi-orchestration' || args[0] === 'llm') {
          catalogAt = 0
          groupsAt = 0
        }
      } else if (frame['event'] === 'permission-presets/catalog-changed') {
        emit([{ type: 'settings.changed', namespace: 'permission-presets' }], QUIET)
      } else if (frame['event'] === 'peer-approvals/changed') {
        const payload = asRecord(args[0])
        const pending = typeof payload?.['pending'] === 'number' ? payload['pending'] : 0
        peerApprovalsStore.consumeChanged(pending)
      } else if (frame['event'] === 'peer/answer') {
        // A controlling device's agent settled an ask before the human here.
        // The Host reports the device and the chosen value; `notice` raises a
        // transient toast (see the channel projection) and a transcript row.
        const payload = asRecord(args[0])
        const device = asString(payload?.['device']) ?? 'peer'
        const choice = asString(payload?.['choice']) ?? ''
        emit([{ type: 'notice', level: 'notice', text: `${device} agent chose ${choice}` }], QUIET)
      }
      return
    }
    if (frame['type'] === 'waterfall' && typeof frame['eventId'] === 'string') {
      const eventId = frame['eventId']
      const request = asRecord(frame['request']) ?? {}
      const agentId = asString(frame['agentId'])
      // The Host delivers approval/question waterfalls to every owner Client,
      // not just the window showing that Session. Surface them all: the ask
      // popup is frame-wide, and the answer rides the shared waterfall (the
      // events `clientId`) so first answer wins and the other cards withdraw.
      const origin = asRecord(request['origin'])
      const askSessionId = agentId
        ?? asString(origin?.['rootSessionId'])
        ?? asString(origin?.['childSessionId'])
      if (frame['event'] === 'approval/request') handleApproval(eventId, request)
      else if (frame['event'] === 'user-questions/request') handleQuestion(eventId, request, askSessionId)
      return
    }
    if (frame['type'] === 'cancel' && typeof frame['eventId'] === 'string') {
      const eventId = frame['eventId']
      if (pendingApprovals.delete(eventId)) emit([{ type: 'permission.settled', requestId: eventId, outcome: 'cancelled' }], QUIET)
      if (pendingQuestions.delete(eventId)) emit([{ type: 'question.settled', requestId: eventId }], QUIET)
    }
  }

  const handleApproval = (eventId: string, request: Record<string, unknown>): void => {
    if (clientId === undefined) return
    const display = asRecord(request['displayReason'])
    const title = asString(display?.['en']) ?? asString(request['reason'])
    const view: PermissionRequestView = {
      requestId: eventId,
      toolName: asString(request['toolName']) ?? 'tool',
      options: approvalOptions(request['broadAllow']),
      ...(asString(request['callId']) === undefined ? {} : { callId: asString(request['callId'])! }),
      ...(title === undefined ? {} : { title }),
      ...(asString(request['reason']) === undefined ? {} : { description: asString(request['reason'])! }),
    }
    pendingApprovals.set(eventId, { clientId, requestId: eventId, view })
    setStatus('requires-action')
    emit([{ type: 'permission.request', request: view }], QUIET)
  }

  const handleQuestion = (eventId: string, request: Record<string, unknown>, askSessionId?: string): void => {
    if (clientId === undefined) return
    const wait = asRecord(request['wait'])
    const callId = asString(wait?.['callId']) ?? asString(request['sourceCallId'])
    const questions = Array.isArray(request['questions']) ? request['questions'] as host.WireQuestionItem[] : []
    const view: QuestionRequestView = {
      requestId: eventId,
      ...(callId === undefined ? {} : { callId }),
      questions: questions.map(questionView),
    }
    pendingQuestions.set(eventId, {
      requestId: eventId,
      ...(callId === undefined ? {} : { callId }),
      clientId,
      ...(askSessionId === undefined ? {} : { sessionId: askSessionId }),
      viaWaterfall: true,
      questions,
      view,
    })
    setStatus('requires-action')
    emit([{ type: 'question.request', request: view }], QUIET)
  }

  // ── passive state / queue ──────────────────────────────────────────────

  const emitPending = (items: readonly PendingItem[], claimed: readonly string[] = []): void => {
    emit([{
      type: 'pending.changed',
      items,
      ...(claimed.length === 0 ? {} : { claimed }),
    }], QUIET)
  }

  const claimAllPending = (): void => {
    if (knownPending.size === 0) return
    const ids = [...knownPending.keys()]
    knownPending = new Map()
    lastQueueIds = new Set()
    for (const id of ids) submittedAt.delete(id)
    emitPending([], ids)
  }

  const syncQueue = (queue: readonly QueueItem[] | null): void => {
    if (queue === null) return
    const next = new Map<string, PendingItem>()
    for (const item of queue) {
      if (item.placement === 'context') continue
      const id = item.rpcId ?? item.id
      next.set(id, { id, text: queueText(item.content), placement: item.placement === 'steering' ? 'steer' : 'followup' })
    }
    const claimed = [...lastQueueIds].filter(id => !next.has(id))
    for (const id of claimed) {
      next.delete(id)
      knownPending.delete(id)
      submittedAt.delete(id)
    }
    for (const [id, item] of knownPending) if (!next.has(id)) next.set(id, item)
    const items = [...next.values()]
    knownPending = next
    lastQueueIds = new Set(queue.filter(item => item.placement !== 'context').map(item => item.rpcId ?? item.id))
    const changed = items.length > 0 || claimed.length > 0
    if (changed) emitPending(items, claimed)
  }

  const reconcileSubmitted = async (id: string): Promise<void> => {
    if (disposed) return
    try { onStateFrame(await host.readState(client, sessionId)) } catch { /* poll retries */ }
    if (disposed || knownPending.has(id) || lastQueueIds.has(id)) return
    submittedAt.delete(id)
    emitPending([...knownPending.values()], [id])
  }

  const onStateFrame = (value: unknown): void => {
    const state = asRecord(value)
    if (state === undefined) return
    const queue = Array.isArray(state['queue']) ? state['queue'] as QueueItem[] : null
    syncQueue(queue)
    if (state['running'] === true) setStatus('running')
    else if (state['active'] === true && status === 'running') setStatus('idle')
  }

  // ── jobs ───────────────────────────────────────────────────────────────

  const onJobsFrame = (value: unknown): void => {
    const frame = asRecord(value)
    if (frame?.['type'] !== 'rows') return
    const jobs = Array.isArray(frame['jobs']) ? frame['jobs'] as host.WireJobView[] : []
    const events: AgentEvent[] = []
    for (const job of jobs) {
      const known = knownJobs.get(job.id)
      if (known === undefined) {
        events.push({
          type: 'task.start',
          taskId: job.id,
          kind: job.kind,
          description: job.label,
          background: true,
          time: job.startedAt,
        })
      }
      if (job.status === 'completed' || job.status === 'killed' || job.status === 'failed') {
        if (known !== job.status) {
          events.push({
            type: 'task.end',
            taskId: job.id,
            status: job.status === 'completed' ? 'completed' : job.status === 'killed' ? 'stopped' : 'failed',
            ...(job.detail === undefined ? {} : { summary: job.detail }),
            time: job.finishedAt ?? Date.now(),
          })
        }
        knownJobs.set(job.id, job.status)
      } else {
        if (known !== undefined && known !== job.status) {
          events.push({ type: 'task.update', taskId: job.id, patch: { status: 'running' } })
        }
        knownJobs.set(job.id, job.status)
      }
    }
    emit(events, QUIET)
  }

  // ── execution latch / sub-agent tree ───────────────────────────────────

  const applyLatch = (state: host.WireExecutionState): void => {
    if (state.model !== undefined) {
      const sameRoute = currentModel !== undefined
        && currentModel.provider === state.model.provider
        && currentModel.model === state.model.model
      // Prefer the incoming chain (the Host may already carry the group-only
      // default); otherwise keep the current chain for the same route.
      const chain = state.model.chain ?? (sameRoute ? currentModel?.chain : undefined)
      const next = { ...state.model, ...(chain === undefined || chain === '' ? {} : { chain }) }
      const merged = withDefaultChain(next)
      const changed = !sameSelection(currentModel, merged)
      currentModel = merged
      if (changed) emit([{ type: 'model.changed', model: displayModelOf(merged, modelGroups, state.model.model), provider: selectionEventProvider(merged, channelProvider()), source: 'resume' }], QUIET)
      // The execution-state snapshot is what usually carries a chain selection
      // on a fresh session (the modelSelection projection may not exist yet),
      // so resolve the group label here too.
      ensureModelGroupLabel(currentModel?.chain)
    }
    if (state.latch === 'running' || state.latch === 'waiting_subagents') setStatus('running')
    else if (state.latch === 'waiting_approval') setStatus('requires-action')
    else setStatus('idle')
  }

  const applyDigest = (digest: host.WireDigest): void => {
    const seen = new Set<string>()
    const events: AgentEvent[] = []
    const now = (): number => Date.now()
    const startEvent = (child: host.WireDigestSubagent): AgentEvent => ({
      type: 'subagent.start',
      agentId: child.childSessionId,
      description: child.queryPreview ?? 'subagent',
      background: child.mode !== 'one-shot',
      time: now(),
    })
    for (const child of digest.subagentTree) {
      seen.add(child.childSessionId)
      descendantIds.add(child.childSessionId)
      const previous = knownSubagents.get(child.childSessionId)
      // The Host reports `idle` once a child's turn ended and `inactive` after
      // the agent is evicted. Both are terminal for the row; only `running`
      // is live. The old code only ended on `inactive`, so a finished child
      // sat on `running` until it was evicted.
      const live = child.status === 'running'
      if (previous === undefined) {
        events.push(startEvent(child))
        if (!live) events.push({ type: 'subagent.end', agentId: child.childSessionId, status: 'completed', time: now() })
      } else if (live && previous !== 'running') {
        // A settled child running again is a new epoch of the same agent id;
        // the start edge resets the row and clears its terminal fields.
        events.push(startEvent(child))
      } else if (!live && previous === 'running') {
        events.push({ type: 'subagent.end', agentId: child.childSessionId, status: 'completed', time: now() })
      }
      knownSubagents.set(child.childSessionId, child.status)
    }
    for (const id of [...knownSubagents.keys()]) {
      if (seen.has(id)) continue
      knownSubagents.delete(id)
      events.push({ type: 'subagent.end', agentId: id, status: 'completed', time: now() })
    }
    emit(events, QUIET)
  }

  const poll = async (): Promise<void> => {
    if (disposed) return
    pollTick += 1
    try {
      applyLatch(await host.readExecutionState(client, sessionId))
    } catch { /* transient; next poll retries */ }
    if (pollTick % DIGEST_EVERY === 0) {
      try { applyDigest(await host.readDigest(client, sessionId)) } catch { /* digest optional */ }
    }
  }

  // ── model / effort / preset catalogs ───────────────────────────────────

  const ensureCatalog = async (force = false): Promise<void> => {
    if (!force && modelCatalog !== undefined && Date.now() - catalogAt < CATALOG_TTL_MS) return
    if (catalogLoading !== undefined) return await catalogLoading
    catalogLoading = (async () => {
      try {
        modelCatalog = await host.readModelCatalog(client)
        catalogAt = Date.now()
        if (currentModel === undefined && modelCatalog.default !== undefined) {
          currentModel = { ...modelCatalog.default }
        } else if (currentModel !== undefined && currentModel.chain === undefined) {
          // A projection read BEFORE the catalog (a resumed session) can carry
          // the concrete member while the Host's default names the group. The
          // group is the user-facing selection: adopt its chain so the footer
          // chip reads “Free” from the first paint, not a bare flash model.
          currentModel = withDefaultChain(currentModel)
        }
        // A fresh catalog can unlock effort levels and the footer model.
        if (!disposed) {
          if (currentModel !== undefined) emit([{ type: 'model.changed', model: displayModelOf(currentModel, modelGroups), provider: selectionEventProvider(currentModel, channelProvider()), source: 'resume' }], QUIET)
          emit([{ type: 'effort.changed', effort: currentEffort ?? null }], QUIET)
        }
      } catch { /* a bare Host may not mount the catalog */ } finally {
        catalogLoading = undefined
      }
    })()
    return await catalogLoading
  }

  const ensureGroups = async (force = false): Promise<void> => {
    if (!force && groupsAt > 0 && Date.now() - groupsAt < CATALOG_TTL_MS) return
    if (groupsLoading !== undefined) return await groupsLoading
    groupsLoading = (async () => {
      try {
        const artifact = await host.describeArtifact(client, 'modelChains.resolved', groupsRevision)
        if (artifact !== undefined) {
          groupsRevision = artifact.revision
          // `changed: false` means the revision did not move and the Host
          // omitted `value`. Parsing that undefined payload as "no groups"
          // would erase a valid chain list on the first TTL expiry.
          if (artifact.changed !== false) {
            modelGroups = host.parseModelGroups(artifact.value)
            // An artifact that has not resolved any group yet (the Host
            // computes it at boot) is retried on the next list instead of
            // being cached as "no groups" for the whole TTL.
            groupsAt = modelGroups.length === 0 ? 0 : Date.now()
          } else {
            // `changed:false` with no value cached so far (a first read before
            // the Host finished resolving the artifact) must not pin "no
            // groups" for the whole TTL — the footer would keep showing the
            // raw chain id instead of the group label ("Free").
            groupsAt = modelGroups.length === 0 ? 0 : Date.now()
          }
        } else if (groupsRevision === undefined) {
          modelGroups = []
          groupsAt = 0
        }
      } catch { /* artifact absent on a bare Host */ } finally {
        groupsLoading = undefined
      }
    })()
    return await groupsLoading
  }

  /**
   * Whether the catalogue read so far is complete enough to paint. A Host
   * that records a default chain must also have resolved that chain (members
   * or selector links); otherwise the picker would show the bare default
   * model instead of the group the Web shows. A catalogue with no default
   * chain (a bare Host) counts as settled: there is nothing to wait for.
   */
  const catalogSettled = (): boolean => {
    const defaultChain = modelCatalog?.default?.chain
    if (defaultChain === undefined) return true
    const group = modelGroups.find(candidate => candidate.id === defaultChain)
    return group !== undefined && (group.members.length + group.links.length) > 0
  }
  /**
   * A catalogue that has not listed the dynamic routes yet: no chain artifact
   * and at most the single deployment-default route in the Host catalog. A
   * bare Host with no groups also lands here, so the loop below stops after
   * one stable extra read rather than assuming a chain must exist.
   */
  const catalogThin = (): boolean =>
    modelGroups.length === 0
    && (modelCatalog?.groups ?? []).reduce((sum, group) => sum + group.models.length, 0) <= 1
  /**
   * Wait for the cold-start catalogue before the picker lists it. A settled
   * cache (a non-thin catalogue whose default chain resolved) returns on the
   * first pass; an incomplete boot pays the poll delay until it is ready or
   * the budget elapses. A Host that never mounts the catalog endpoint (the
   * read throws, leaving `modelCatalog` undefined) stops after two stable
   * misses — there is nothing left to wait for.
   */
  const settleCatalog = async (): Promise<void> => {
    const started = Date.now()
    let reads = 0
    for (;;) {
      await ensureCatalog(reads > 0)
      await ensureGroups(reads > 0)
      reads += 1
      if (!catalogThin() && catalogSettled()) return
      // The endpoint itself is absent (a bare Host): retrying cannot help.
      if (modelCatalog === undefined && reads >= 2) return
      // A thin snapshot is never paintable: the Host records a default chain
      // (still building) or looks identical to a pre-build Host. Keep polling
      // for the budget while the picker shows its Loading row.
      if (Date.now() - started >= CATALOG_SETTLE_BUDGET_MS) return
      await new Promise<void>(resolve => setTimeout(resolve, CATALOG_SETTLE_DELAY_MS))
    }
  }

  /**
   * Single-flight background settle used by session startup and by the model
   * chip's lazy `display()`. It is the same bounded wait the picker uses, so
   * the footer chip resolves without the user opening the picker.
   */
  let catalogReady: Promise<void> | undefined
  const ensureCatalogReady = (): Promise<void> => {
    if (catalogReady === undefined) {
      catalogReady = settleCatalog().finally(() => { catalogReady = undefined })
    }
    return catalogReady
  }

  /**
   * Load the resolved model-group artifact so `models.display()` renders a
   * chain selection as its group label (the Web's “Free” chip) instead of the
   * raw chain id, then re-announce the model once it lands. A no-op when the
   * groups are already known. Runs on a microtask so it is safe to call from
   * code that executes before `ensureGroups` is initialized.
   */
  function ensureModelGroupLabel(chain: string | undefined): void {
    if (chain === undefined || modelGroups.length > 0) return
    queueMicrotask(() => {
      // Force: a previous empty result (Host artifact not resolved yet) must
      // not pin the raw chain id for the whole TTL.
      void ensureGroups(true).then(() => {
        if (disposed || currentModel?.chain !== chain) return
        emit([{ type: 'model.changed', model: displayModelOf(currentModel, modelGroups), provider: `chain:${chain}`, source: 'resume' }], QUIET)
      }).catch(() => undefined)
    })
  }

  /**
   * The Host's resolved catalogue visibility (`catalogRules.resolved`), the
   * same source the Web picker filters by. Cached with the catalogue TTL and
   * refreshed when a settings change re-announces the catalog; a Host without
   * the artifact/documented map leaves `modelVisibility` undefined, which
   * means default-visible (never "hide everything").
   */
  const ensureVisibility = async (force = false): Promise<void> => {
    if (!force && modelVisibility !== undefined && Date.now() - visibilityAt < CATALOG_TTL_MS) return
    if (visibilityLoading !== undefined) return await visibilityLoading
    visibilityLoading = (async () => {
      try {
        const result = await host.readCatalogVisibility(client, visibilityRevision)
        if (result !== undefined) {
          if (result.revision >= 0) visibilityRevision = result.revision
          if (result.value !== undefined) modelVisibility = result.value
          visibilityAt = Date.now()
        }
      } catch { /* absence is default-visible */ } finally {
        visibilityLoading = undefined
      }
    })()
    return await visibilityLoading
  }

  const ensurePresets = async (force = false): Promise<void> => {
    if (!force && presetRoster !== undefined && Date.now() - presetAt < PRESET_TTL_MS) return
    if (presetLoading !== undefined) return await presetLoading
    presetLoading = (async () => {
      try {
        const roster = await host.listPresets(client)
        presetRoster = Array.isArray(roster.presets) ? roster.presets : []
        presetAt = Date.now()
      } catch { presetRoster = [] } finally {
        presetLoading = undefined
      }
    })()
    return await presetLoading
  }

  const modelInfo = (provider: string, model: string): host.WireModelCatalogModel | undefined =>
    modelCatalog?.groups.find(group => group.id === provider)?.models.find(entry => entry.id === model)

  /** A humanized chain id, used when the group artifact has not resolved yet. */
  const humanizeChain = (chain: string): string => {
    const humanized = chain.split(/[-_.\s]+/u).filter(part => part !== '')
      .map(part => part[0]!.toUpperCase() + part.slice(1)).join(' ')
    return humanized === '' ? chain : humanized
  }

  /**
   * Adopt the Host default's group id when a selection names the same route
   * (or the blank group-only default) without a chain. The `modelSelection`
   * projection may lag the catalog and paint a concrete member until the
   * first prompt re-resolves the chain.
   */
  const withDefaultChain = (selection: host.WireModelSelection): host.WireModelSelection =>
    adoptDefaultChain(selection, modelCatalog?.default, modelGroups)

  /**
   * Resolve one ModelRef to the wire selection. A synthetic `chain:<id>`
   * provider is the group itself (group-only shape, no pinned member); a
   * concrete row is an explicit single-model route and saves only that model.
   */
  const resolveRef = (ref: ModelRef): host.WireModelSelection | undefined =>
    resolveModelRef(ref, currentModel, modelCatalog?.default)

  const catalogOptions = (): ModelOption[] => {
    const options: ModelOption[] = []
    const seen = new Set<string>()
    const push = (option: ModelOption): void => {
      const key = `${option.provider ?? ''}\u0000${option.id}`
      if (seen.has(key)) return
      seen.add(key)
      options.push(option)
    }
    // One collapsed row per enabled group selects the chain itself
    // (`chain:<id>`), exactly like the Web one-button picker. Its members
    // follow as explicit routes; the picker reveals them only when the group
    // is expanded, so a member pick is a separate action.
    for (const group of modelGroups) {
      if (group.disabled) continue
      const first = group.members[0] ?? group.links[0]
      if (first === undefined) continue
      push({
        provider: `chain:${group.id}`,
        id: first.model,
        label: group.label,
        description: `${group.members.length || group.links.length} models · group ${group.id}`,
        group: group.id,
        groupLabel: group.label,
        chainHead: true,
      })
      for (const member of group.members) {
        const info = modelInfo(member.provider, member.model)
        push({
          provider: member.provider,
          id: member.model,
          label: `${group.label} / ${info?.name ?? member.model}`,
          description: `via ${group.label} · ${member.provider}/${member.model}`,
          group: group.id,
          groupLabel: group.label,
          ...(isCatalogHidden(modelVisibility, member.provider, member.model) ? { hidden: true } : {}),
        })
      }
    }
    // The group artifact can lag the catalog on a fresh/resumed session. Do
    // not hide the Host default's group: synthesize its head row so `/model`
    // on the launchpad lists Free (and selecting it re-binds the chain).
    const defaultChain = modelCatalog?.default.chain
    if (defaultChain !== undefined && !modelGroups.some(group => group.id === defaultChain)) {
      const label = humanizeChain(defaultChain)
      const member = modelCatalog?.default
      if (member !== undefined) {
        push({
          provider: `chain:${defaultChain}`,
          id: member.model,
          label,
          description: 'Host default group',
          group: defaultChain,
          groupLabel: label,
          chainHead: true,
        })
      }
    }
    for (const group of modelCatalog?.groups ?? []) {
      for (const model of group.models) {
        push({
          provider: group.id,
          id: model.id,
          label: `${group.name} / ${model.name}`,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(isCatalogHidden(modelVisibility, group.id, model.id) ? { hidden: true } : {}),
        })
      }
    }
    return options
  }

  const currentRef = (): ModelRef => currentRefOf(currentModel, modelGroups)

  const effortLevels = (ref?: ModelRef): EffortOption[] => {
    const resolved = ref === undefined
      ? representativeSelection(currentModel, modelGroups, modelCatalog?.default)
      : representativeSelection(resolveRef(ref), modelGroups)
    if (resolved === undefined) return []
    return (modelInfo(resolved.provider, resolved.model)?.reasoning?.efforts ?? []).map(effort => ({ id: effort.id, label: effort.name }))
  }

  const applySelection = async (selection: host.WireModelSelection): Promise<ModelSwitchOutcome> => {
    try {
      const result = await host.selectModel(client, { sessionId, ...selection })
      const selected = result.selected
      currentModel = { ...selected }
      currentEffort = selected.reasoningEffort
      emit([{ type: 'model.changed', model: displayModelOf(selected, modelGroups, selection.model), provider: selectionEventProvider(selected, channelProvider()), source: 'user' }], QUIET)
      emit([{ type: 'effort.changed', effort: selected.reasoningEffort ?? null }], QUIET)
      return { kind: 'switched' }
    } catch (error) {
      return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
    }
  }

  // ── permissions / questions ────────────────────────────────────────────

  const respondPermission = (requestId: string, decision: PermissionDecision): void => {
    const pending = pendingApprovals.get(requestId)
    pendingApprovals.delete(requestId)
    if (pending !== undefined) {
      const value = decision.kind === 'allow-once'
        ? 'allowed-once'
        : decision.kind === 'allow-always'
          ? (decision.optionId === 'allow-always-broad' ? 'allowed-always-broad' : 'allowed-always')
          : 'rejected'
      void client.answer(pending.clientId, requestId, value).catch((error: unknown) => {
        emit([{ type: 'notice', level: 'warning', text: `Enpoi approval answer failed: ${error instanceof Error ? error.message : String(error)}` }], QUIET)
      })
    }
    emit([{ type: 'permission.settled', requestId, outcome: decision.kind === 'reject' ? 'rejected' : decision.kind }], QUIET)
    if (pendingApprovals.size === 0 && status === 'requires-action') setStatus('running')
  }

  const respondQuestion = (requestId: string, answers: QuestionAnswers): void => {
    const pending = pendingQuestions.get(requestId)
    pendingQuestions.delete(requestId)
    if (pending === undefined) return
    const wireAnswers = pending.questions.map((question, index) => {
      const answer = answers.answers[index]
      return {
        id: question.id,
        selected: answer?.selected === undefined ? [] : [...answer.selected],
        ...(answer?.custom === undefined || answer.custom === '' ? {} : { custom: answer.custom }),
      }
    })
    const value = { answers: wireAnswers }
    if (pending.viaWaterfall && pending.clientId !== undefined) {
      void client.answer(pending.clientId, requestId, value).catch(() => undefined)
    }
    if (pending.callId !== undefined) {
      // A global ask from another Session must reply through its own Session,
      // not the one this terminal happens to have open.
      void host.answerQuestion(client, pending.sessionId ?? sessionId, pending.callId, value).catch(() => undefined)
    }
    emit([{ type: 'question.settled', requestId }], QUIET)
    if (pendingQuestions.size === 0 && status === 'requires-action') setStatus('running')
  }

  const cancelQuestion = (requestId: string): void => {
    const pending = pendingQuestions.get(requestId)
    pendingQuestions.delete(requestId)
    if (pending?.viaWaterfall === true && pending.clientId !== undefined) {
      void client.reject(pending.clientId, requestId, { name: 'UserQuestionError', message: 'the user dismissed the question', code: 'ASK_CANCELLED' }).catch(() => undefined)
    }
    emit([{ type: 'question.settled', requestId }], QUIET)
  }

  // ── start ──────────────────────────────────────────────────────────────

  async function start(): Promise<void> {
    if (parentSessionId !== undefined) {
      emit([{ type: 'notice', level: 'info', text: 'Subagent session (read-only): the Host refuses prompts for child sessions; open the parent to continue work.' }], QUIET)
    }
    try {
      await history()
    } catch (error) {
      if (!isMissingSessionError(error)) {
        emit([{ type: 'notice', level: 'warning', text: `Enpoi history read failed: ${error instanceof Error ? error.message : String(error)}` }], QUIET)
      }
    }
    if (disposed) return
    // Seed projections and passive state before the live streams so a bind
    // paints the current model/preset/queue immediately.
    try {
      const baseline = await host.readProjections(client, sessionId)
      const values = asRecord(baseline?.['values'])
      if (values !== undefined) for (const [key, val] of Object.entries(values)) applyProjection(key, val)
    } catch { /* projections optional */ }
    try { onStateFrame(await host.readState(client, sessionId)) } catch { /* state optional */ }

    const follow = {
      address: address(sessionId, parentSessionId),
      activate: true,
      assistantStream: true,
      maxMessages: 200,
      ...(lastSeq > 0 ? { afterSeq: lastSeq } : {}),
    }
    followId = client.open('session/follow', { request: follow }, {
      onItem: onFollowFrame,
      onEnd: () => { if (!disposed) setStatus('idle') },
      onError: message => emit([{ type: 'notice', level: 'warning', text: `Enpoi follow stream: ${message}` }], QUIET),
      // A Host restart reopens the logical stream; resume from the latest
      // durable cursor so reconnection neither drops nor replays events.
      refresh: () => ({
        request: {
          ...follow,
          ...(lastSeq > 0 ? { afterSeq: lastSeq } : {}),
        },
      }),
    })
    eventsId = client.open('$events', {}, {
      onItem: onEventFrame,
      onError: message => emit([{ type: 'notice', level: 'warning', text: `Enpoi event stream: ${message}` }], QUIET),
    })
    projectionsId = client.open('session/observeProjections', { request: { sessionId } }, {
      onItem: onProjectionFrame,
      onError: () => undefined,
    })
    stateId = client.open('session/observeState', { request: { sessionId } }, {
      onItem: onStateFrame,
      onError: () => undefined,
    })
    jobsId = client.open('job/list', { request: { sessionId } }, {
      onItem: onJobsFrame,
      onError: () => undefined,
    })
    void ensureCatalogReady()
    void ensurePresets()
    pollTimer = setInterval(() => { void poll() }, POLL_MS)
    void poll()
  }

  const sessionAdmin: SessionAdminActions = {
    async archive(target) {
      await host.archiveSession(client, target, true)
    },
    async unarchive(target) {
      await host.unarchiveSession(client, target)
    },
    async move(target, targetWorkspaceId) {
      await host.moveSession(client, target, targetWorkspaceId)
    },
    listArchived() {
      return host.listArchivedSessions(client)
    },
    async fork(target) {
      const result = await host.forkSessionWithTitle(client, target)
      return result.sessionId
    },
    exportMarkdown(target) {
      return client.getText('api/session.markdown', { sessionId: target })
    },
    async feedbackList(target) {
      return await host.listMessageFeedback(client, target)
    },
    async feedbackSet(target, messageId, rating) {
      // One optimistic attempt, then one conflict retry with the Host's own
      // current version. Read-then-write is the protocol's compare-and-set.
      const attempt = async (): Promise<void> => {
        const current = (await host.listMessageFeedback(client, target))
          .find(item => item.messageId === messageId)
        if (rating === null) {
          if (current?.version === undefined) return
          await host.deleteMessageFeedback(client, target, messageId, current.version)
          return
        }
        await host.putMessageFeedback(client, {
          sessionId: target,
          messageId,
          rating,
          ifVersion: current?.version ?? null,
        })
      }
      try {
        await attempt()
      } catch {
        await attempt()
      }
    },
  }

  /**
   * Read one child's own durable journal through the Host's subagent address.
   * The child Session is only addressable with its durable parent, so every
   * read carries this session's id. Leaf events become the same lane
   * vocabulary the local kernel's transcript page returns; the detail scene
   * folds them exactly like a backend-owned child log.
   */
  const readChildTranscript = async (
    agentId: string,
    window?: SubagentTranscriptWindow,
  ): Promise<SubagentTranscriptPage> => {
    const limit = window === undefined ? 500 : Math.max(1, Math.min(window.count, 500))
    // `sourceCursor` is the exclusive `beforeSeq` for the next older page: a
    // seq cursor survives journal growth, unlike a count captured earlier.
    const beforeSeq = window?.sourceCursor === undefined ? undefined : Number(window.sourceCursor)
    const page = await host.readEvents(
      client, agentId, limit, undefined, sessionId,
      beforeSeq === undefined || !Number.isFinite(beforeSeq) ? undefined : beforeSeq,
    )
    const events: AgentEvent[] = []
    const uuids: string[] = []
    let firstSeq: number | undefined
    let lastSeq: number | undefined
    for (const record of page.records ?? []) {
      if (record.type !== 'event') continue
      const raw = asRecord(record.event)
      const seq = typeof raw?.['seq'] === 'number' ? raw['seq'] as number : undefined
      if (seq !== undefined) {
        if (firstSeq === undefined || seq < firstSeq) firstSeq = seq
        if (lastSeq === undefined || seq > lastSeq) lastSeq = seq
      }
      for (const translated of translateJournalEvent(record.event)) {
        if (translated.type !== 'assistant.message' && translated.type !== 'tool.call' && translated.type !== 'tool.result') continue
        // The lane vocabulary keys a child event by its delegating call; the
        // detail page groups by this child, so the child id is the anchor.
        events.push({ ...translated, parentCallId: agentId })
        if (translated.type === 'assistant.message') uuids.push(translated.anchor)
      }
    }
    const nextCursor = firstSeq === undefined ? undefined : firstSeq - 1
    return {
      events,
      // A root child (depth 1) has no durable parent_agent_id on its messages.
      parentAgentId: null,
      uuids,
      hasOlder: page.hasMore === true && nextCursor !== undefined && nextCursor >= 0,
      // Count paging is the Host's contract; a seq cursor cannot report how
      // many messages precede the page, so the scene uses `hasOlder` only.
      skippedFromStart: 0,
      ...(nextCursor === undefined ? {} : { sourceCursor: String(nextCursor) }),
    }
  }

  const capabilities: SessionCapabilities = {
    native: {},
    sideChat: {
      async ask(request) {
        const threadId = request.threadId ?? request.newThreadId
        const onAbort = (): void => {
          if (threadId !== undefined) void host.sideChatStop(client, threadId).catch(() => undefined)
        }
        request.signal?.addEventListener('abort', onAbort, { once: true })
        try {
          return await host.sideChatAsk(client, request)
        } finally {
          request.signal?.removeEventListener('abort', onAbort)
        }
      },
      threads: sessionId => host.sideChatThreads(client, sessionId),
      defaultRoute: () => host.sideChatDefaultRoute(client),
      stop: threadId => host.sideChatStop(client, threadId),
      close: threadId => host.sideChatClose(client, threadId),
    },
    workspaces: {
      list: () => readWorkspaceEntries(client),
    },
    sessionAdmin,
    plan: {
      active: () => planActive,
      pending: () => planPending,
      async set(on) {
        if (on === planActive) return
        await host.executeCommand(client, sessionId, on ? '/plan' : '/plan off')
        // The Host journals `plan/mode` and the projection catches up; paint
        // the target immediately so the chip reflects this keystroke.
        planActive = on
        planPending = false
        emit([{ type: 'plan.mode', active: on }], QUIET)
      },
    },
    attachments: {
      async stage(input) {
        const name = input.name.trim() === '' ? 'attachment' : input.name.trim()
        const upload = await host.uploadFile(client, sessionId, Buffer.from(input.data).toString('base64'), name)
        const id = `att-${++attachmentSeq}`
        const view: StagedAttachmentView = {
          id,
          name: upload.file.name === '' ? name : upload.file.name,
          bytes: upload.file.bytes,
          kind: (input.mediaType ?? '').startsWith('image/') ? 'image' : 'file',
        }
        stagedAttachments.set(id, { ...view, receiptId: upload.receiptId })
        return view
      },
      list: () => [...stagedAttachments.values()],
      remove: id => { stagedAttachments.delete(id) },
    },
    permissions: {
      respond: respondPermission,
      pending: () => [...pendingApprovals.values()].map(pending => pending.view),
    },
    questions: {
      respond: respondQuestion,
      cancel: cancelQuestion,
    },
    models: {
      async list() {
        // Re-read the visibility map on every picker open (revision-aware: an
        // unchanged map is one cheap answer, a Web hide/show is immediate).
        // Settle first: the very first open after a cold boot must list the
        // Host's real catalogue/groups, not a partially built one, without
        // needing a warm-up or an effort change in between.
        await settleCatalog()
        await ensureVisibility(true)
        // The group artifact resolves after the catalog; re-announce the
        // selection so the footer chip can switch from the member name/id to
        // the group label (display() reads modelGroups).
        if (!disposed && currentModel?.chain !== undefined) {
          emit([{ type: 'model.changed', model: displayModelOf(currentModel, modelGroups), provider: selectionEventProvider(currentModel, channelProvider()), source: 'resume' }], QUIET)
        }
        return catalogOptions()
      },
      current: currentRef,
      async set(ref) {
        const resolved = resolveRef(ref)
        if (resolved === undefined) return { kind: 'refused', reason: `unknown model ${ref.provider ?? ''}/${ref.model}` }
        return await applySelection(resolved)
      },
      display: () => {
        const selected = currentModel
        if (selected === undefined) {
          // The chip must never stay on `…` waiting for the user to open the
          // picker: kick the same bounded settle the picker uses and announce
          // the model once it lands. Single-flight, so repeated renders are
          // free.
          if (!disposed) {
            void ensureCatalogReady().then(() => {
              if (disposed || currentModel === undefined) return
              emit([{ type: 'model.changed', model: displayModelOf(currentModel, modelGroups), provider: selectionEventProvider(currentModel, channelProvider()), source: 'resume' }], QUIET)
            }).catch(() => undefined)
          }
          return undefined
        }
        // A chain selection shows the GROUP label (the Web's `Free` chip), not
        // the member that happens to serve the next request. Falls back to the
        // id when the group artifact has not resolved yet.
        if (selected.chain !== undefined) {
          const chain = selected.chain
          const label = modelGroups.find(group => group.id === chain)?.label
          if (label !== undefined) return label
          // Before the group artifact resolves (or on a Host that does not
          // serve it), show a readable group name instead of the raw id, so a
          // fresh session's chip reads “Free” not “free”. ensureModelGroupLabel
          // later replaces this with the Host's own label.
          const humanized = chain.split(/[-_.\s]+/u).filter(part => part !== '')
            .map(part => part[0]!.toUpperCase() + part.slice(1)).join(' ')
          return humanized === '' ? chain : humanized
        }
        return modelInfo(selected.provider, selected.model)?.name
      },
    },
    effort: {
      levels: () => effortLevels(),
      levelsAvailable: modelCatalog !== undefined,
      forModel: (ref) => {
        const resolved = representativeSelection(resolveRef(ref), modelGroups)
        const info = resolved === undefined ? undefined : modelInfo(resolved.provider, resolved.model)
        return { levels: effortLevels(ref), defaultEffort: info?.reasoning?.defaultEffort }
      },
      current: () => currentEffort,
      async set(id) {
        const resolved = currentModel ?? modelCatalog?.default
        if (resolved === undefined) return
        // Preserve exactly the selection the user made: a single-model pick
        // stays a single model (no chain is invented), a group stays group-only.
        await applySelection(withReasoningEffort({
          provider: resolved.provider ?? '',
          model: resolved.model ?? '',
          ...(resolved.chain === undefined ? {} : { chain: resolved.chain }),
        }, id))
      },
    },
    presets: {
      async list() {
        await ensurePresets()
        return (presetRoster ?? []).map(preset => ({
          id: preset.id,
          isDefault: preset.isDefault === true,
          ...(preset.name === undefined ? {} : { name: preset.name }),
          ...(preset.description === undefined ? {} : { description: preset.description }),
          ...(preset.broken === undefined ? {} : { broken: preset.broken }),
        }))
      },
      current: () => currentPreset,
      async select(id) {
        try {
          const selected = await host.selectPreset(client, sessionId, id)
          currentPreset = selected
          // The Host journal carries the one transcript marker; this only keeps
          // the footer chip live without adding a second row.
          emit([{ type: 'preset.current', preset: selected }], QUIET)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          // The Host refuses a preset change once a session has started. Say
          // that plainly instead of surfacing the raw capability failure: the
          // user needs to know the preset is locked, not that "preset" failed.
          if (/started|blank|lock/iu.test(message)) {
            throw new Error(`this session has already started, so its preset is locked (current: ${currentPreset ?? 'unknown'}); start a new session to switch — ${message}`)
          }
          throw error
        }
      },
    },
    context: {
      async usage(detail) {
        const usage = lastUsage ?? {}
        const used = (usage.input ?? 0) + (usage.output ?? 0)
        const categories = [
          { name: 'input', tokens: usage.input ?? 0, kind: 'used' },
          { name: 'output', tokens: usage.output ?? 0, kind: 'used' },
          ...(usage.cacheRead === undefined ? [] : [{ name: 'cache read', tokens: usage.cacheRead, kind: 'used' }]),
          ...(usage.cacheWrite === undefined ? [] : [{ name: 'cache write', tokens: usage.cacheWrite, kind: 'used' }]),
        ]
        return {
          used,
          ...(contextWindow === undefined ? {} : { max: contextWindow }),
          categories: detail === 'full' ? categories : categories.filter(category => category.tokens > 0),
        }
      },
    },
    tasks: {
      async stop(taskId) {
        try {
          const result = await host.killJob(client, sessionId, taskId)
          return result.outcome === 'requested'
        } catch { return false }
      },
      async readOutput(taskId) {
        return await readJobOutput(client, sessionId, taskId)
      },
    },
    subagents: {
      async interrupt(agentId) {
        try {
          const result = await host.interruptSubagent(client, agentId)
          return result.interrupted !== false
        } catch { return false }
      },
      messaging: 'parent-mediated',
      // The Host journal is the child's real output/tool record; without this
      // the Detail pages had no source and always claimed "no tool calls".
      history: readChildTranscript,
    },
    rename: {
      async rename(title) {
        const result = await host.renameSession(client, sessionId, title)
        emit([{ type: 'session.title', title: result.title, source: 'user' }], QUIET)
      },
    },
    fork: {
      async fork(atSeq) {
        const result = await host.forkSessionWithTitle(client, sessionId, atSeq === undefined ? undefined : Number(atSeq))
        return { backendId: 'enpoi', sessionId: result.sessionId }
      },
    },
  }

  return {
    ref,
    cwd,
    get status() { return status },
    capabilities,
    history,
    subscribe(listener: Listener) {
      listeners.add(listener)
      if (backlog.length > 0) {
        for (const events of backlog.splice(0)) listener(events, SYNC)
      }
      if (!started) {
        started = true
        void start()
      }
      return () => { listeners.delete(listener) }
    },
    async submit(input: AgentInput, placement: SubmitPlacement) {
      if (disposed) return { accepted: false, reason: 'session disposed' }
      const mode = placement === 'steer' || placement === 'now' ? 'steer' : 'queue'
      const clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
      // Host upload receipts ride the same prompt as ordered file blocks
      // (the Web's composer serialization). A failed submit keeps them staged
      // so the user can retry or remove them.
      const receipts = [...stagedAttachments.values()].map(view => view.receiptId)
      try {
        await host.promptSession(client, {
          requestId: input.clientMessageId,
          sessionId,
          mode,
          content: [
            { type: 'text', text: input.text },
            ...receipts.map(receiptId => ({ type: 'file' as const, receiptId })),
          ],
          ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
        })
        if (receipts.length > 0) stagedAttachments.clear()
        // The Host admits the prompt synchronously and starts/joins a turn.
        // Reconcile the channel's preview against the real queue shortly
        // after admission: a still-queued item stays visible, an item the
        // Host already claimed is retired (no phantom "Queued" row).
        submittedAt.set(input.clientMessageId, Date.now())
        setTimeout(() => { void reconcileSubmitted(input.clientMessageId) }, 400)
        return { accepted: true }
      } catch (error) {
        return { accepted: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },
    async cancel(cause: CancelCause): Promise<CancelReceipt> {
      // Leaving the session (switch/dispose) detaches this view only: the Host
      // owns the turn and must keep working. Only an explicit user stop or
      // interrupt asks the Host to cancel.
      if (disposed || cause === 'switch' || cause === 'dispose') return { stillQueued: [], outcome: 'unknown' }
      const intent = cause === 'interrupt' ? 'stop-all' : 'detach'
      try {
        await host.cancelSession(client, sessionId, intent)
        if (cause === 'interrupt') {
          // The Host keeps its inbox across a cancel; a Stop-all drops the
          // queued copies so they cannot run after the interrupt.
          try {
            const state = await host.readState(client, sessionId)
            for (const item of state.queue ?? []) {
              if (item.placement === 'context') continue
              await host.updateQueue(client, sessionId, item.rpcId ?? item.id, { kind: 'remove' }).catch(() => undefined)
            }
          } catch { /* the cancel itself was accepted */ }
          knownPending = new Map()
          lastQueueIds = new Set()
          return { stillQueued: [], outcome: 'confirmed' }
        }
        return { stillQueued: [...lastQueueIds], outcome: 'confirmed' }
      } catch {
        return { stillQueued: [...lastQueueIds], outcome: 'failed' }
      }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      status = 'disposed'
      if (pollTimer !== undefined) clearInterval(pollTimer)
      pollTimer = undefined
      if (followId !== undefined) client.closeStream(followId)
      if (eventsId !== undefined) client.closeStream(eventsId)
      if (projectionsId !== undefined) client.closeStream(projectionsId)
      if (stateId !== undefined) client.closeStream(stateId)
      if (jobsId !== undefined) client.closeStream(jobsId)
      listeners.clear()
      peerApprovalsStore.unbindClient(client)
      client.dispose()
    },
  }
}

/** Read a bounded tail of one job's output through the observation stream. */
async function readJobOutput(client: EnpoiClient, sessionId: string, jobId: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let text = ''
    let settled = false
    let streamId: string | undefined
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (streamId !== undefined) client.closeStream(streamId)
      if (error !== undefined) reject(error)
      else resolve(text)
    }
    const timer = setTimeout(() => finish(), 3_000)
    try {
      streamId = client.open('job/follow', { request: { sessionId, jobId } }, {
        onItem: (value) => {
          const frame = asRecord(value)
          if (frame?.['type'] === 'output' && Array.isArray(frame['chunks'])) {
            for (const chunk of frame['chunks']) {
              const piece = asString(asRecord(chunk)?.['text'])
              if (piece !== undefined) text += piece
              if (text.length > 64_000) { finish(); return }
            }
          } else if (frame?.['type'] === 'status') {
            finish()
          }
        },
        onEnd: () => finish(),
        onError: message => finish(new Error(message)),
      })
    } catch (error) {
      finish(error)
    }
  })
}
