/**
 * enpoi-peer-bridge — the caller side of the device-to-device peer API
 * (doc 69 P2, doc 70, doc 27's thin bridge).
 *
 * A local agent uses eight tools to work with a *remote* harness session:
 * `peer_status` (handshake + latch + model), `peer_sessions` (discover bound
 * sessions across the caller-role pairings), `peer_models` (the routes the
 * peer lets this caller select), `peer_switch_model` (move an idle remote
 * session to another route), `peer_ask` (prompt the remote as an attributed
 * peer turn, follow to a terminal state, return the answer), `peer_asks`
 * (pending remote asks), `peer_answer` (settle one), and `peer_cancel`. A remote approval ask raised while following is surfaced to
 * the local operator through the local approval service when that is usable,
 * and the local decision is relayed back with `peer.answer` — first answer
 * wins; a `peer/conflict` is reported, never retried blind. When the remote
 * ask settles elsewhere first, the follow's next `state` frame withdraws the
 * local card instead of leaving it answerable. A followed turn that enters
 * `waiting_approval` returns EARLY with `status: 'waiting_approval'` and its
 * pending asks, so a non-interactive caller can decide with
 * `peer_asks`/`peer_answer` instead of blocking until `waitMs`; `peer_ask`
 * called again with `resume: <requestId>` continues that same turn to its
 * terminal state without re-prompting. A host that stops answering mid-follow
 * (a sleeping laptop, a cut link) is detected by a reachability probe after
 * `probeIntervalMs` of follow silence and surfaces as
 * `status: 'host_unreachable'`, again without cancelling the remote turn.
 *
 * Pairings are read from `~/.dsh/pairings.yaml` by default; `pairingsPath`
 * points at another document (the live test uses a scratch file and never
 * touches the operator's real one). Follows reconnect with the client's
 * backoff and `peer.page` gap repair; `peer/target-unreachable` surfaces as a
 * tool failure naming the endpoint.
 *
 * @module dsh-enpoi-peer-bridge
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
// Type-only: load the `tools`, `approval`, and `userQuestions` Context augmentations.
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { createHash, randomUUID } from 'node:crypto'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Result or interim state of work this Agent started in another session. */
    'enpoi-peer-notice': { kind: 'enpoi-peer-notice' } & ContextFormed
  }
}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AskNotice, AskRecord, LocalAskDecision, QuestionSelection } from './asks.js'
import {
  appendAskNotice,
  askLabel,
  pairFingerprint,
  askSummary,
  defaultNoticesPath,
  localDecisionToPeerAnswer,
  normalizeQuestionSelections,
  renderQuestion,
  askPendingNoticeText,
  relayAnswerExtras,
  userConfirmedOf,
} from './asks.js'
import type { PeerEventRecord, PeerParticipant, PeerPendingAsk, PeerQuestionAnswer, PeerQuestionItem, PeerRepairHole, PeerWebSocket } from './peer-client.js'
import type { PeerHandshakeValue, PeerInputReceiptKind, PeerPromptValue, PeerStopIntent } from './peer-client.js'
import { PeerBridgeError, PeerClient } from './peer-client.js'
import { registerPeerDebugTool } from './debug-tools.js'
import { DEFAULT_SETTLE_QUIET_MS, isPeerSessionSettled, recordAssistantText, recordParticipant, recordPromptRequestId, recordSourceKind, recordTerminal, recordTurn } from './follow.js'
import {
  appendEngagementNotice,
  classifyPeerSettlement,
  closeEngagement,
  engagementKey,
  engagementOpen,
  interimNoticeText,
  loadEngagements,
  openEngagement,
  saveEngagements,
  settlementNoticeText,
  type EngagementIdentity,
  type EngagementRecord,
  type PeerEngagementNotice,
  type PeerSettlement,
} from './engagement.js'
import { registerRemoteExecTools } from './remote-exec-tools.js'
import { LocalAskCards } from './ask-cards.js'
import { LocalPeerClient, type LocalPeerService, type LocalTarget } from './local-client.ts'
import { registerDeviceTools } from './device-tools.js'
import {
  registerPeerAdminTools,
  deviceIdentitySchema,
  deviceSnapshotSchema,
  localDeviceIdentity,
  localPeerDeviceSnapshot,
  remoteDeviceIdentity,
  remotePeerDeviceSnapshot,
} from './admin-tools.js'
import { hintFor } from '@deepseek-ai/dsh-api-peer'
import type { DialablePairing, PairingDocument } from './pairings.js'
import { callerPairings, defaultPairingsPath, describeCallerPairings, dialAlias, loadCallerPairing, readPairingDocument } from './pairings.js'
import {
  buildPeerClient, callerDevice,
  endpointDescriptionOf,
  isLocalPairing,
  isStickPairing,
  listStickTargets,
  registerConnectionsStoreResolver,
  registerStickTargetResolver,
  resolveCallerTarget,
  stickPairingOf,
  stickTargetLink,
  targetNameOf,
} from './call-target.js'

/** Cordis plugin name. */
export const name = 'enpoi-peer-bridge'

/** The tools service is required; the approval service is optional. */
export const inject = ['tools']

/** Mark a schema subtree live-editable; the pre-0.1.7 vendored schemastery build predates `.volatile()`. */
function live<T extends object>(schema: T): T {
  return (schema as T & { volatile?: () => T }).volatile?.() ?? schema
}

/** Detach every Config field into plain values (idempotent on pre-0.1.7 plain configs). */
function plainConfig<T extends object>(config: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(config)) {
    out[key] = typeof (field as { get?: () => unknown } | undefined)?.get === 'function'
      ? (field as { get: () => unknown }).get()
      : field
  }
  return out as T
}

/** Live-editable plugin configuration. */
export interface Config {
  /** Pairing document path; defaults to `$DSH_HOME/pairings.yaml`. */
  pairingsPath?: Volatile<string>
  /** Durable ask-notice file; defaults to `<pairing dir>/peer-bridge/asks.jsonl`. */
  noticesPath?: Volatile<string>
  /** Durable dispatch handle/outbox file; defaults to `<pairing dir>/peer-bridge/dispatches.json`. */
  dispatchPath?: Volatile<string>
  /** Durable engagement journal; defaults beside the dispatch outbox. */
  engagementsPath?: Volatile<string>
  /** Caller identity reported on the handshake and stamped on prompts. */
  device?: Volatile<string>
  /** Participant name stamped on peer-originated records; defaults to the pairing document's device. */
  participantName?: Volatile<string>
  /** Default `peer_ask` wait in milliseconds (default 300000). */
  waitMs?: Volatile<number>
  /** Quiet window after a terminal before `peer_ask` accepts the session as settled (default 2000). */
  settleMs?: Volatile<number>
  /** Maximum consecutive follow reconnects before `peer/target-unreachable`. */
  maxReconnects?: Volatile<number>
  /** Idle interval before `peer_ask` probes a silent host for reachability (default 30000; 0 disables). */
  probeIntervalMs?: Volatile<number>
  /** Per-device connect/handshake budget for the `peer_status` device list (default 3000; 0 disables the bound). */
  statusProbeTimeoutMs?: Volatile<number>
  /** How long an offline device-list probe result is cached (default 30000; 0 disables caching). */
  statusOfflineCacheMs?: Volatile<number>
  /** Surface/answer remote peer asks. Worker mode sets false until asks have end-to-end job/fence binding. */
  remoteApprovals?: Volatile<boolean>
}

/** Schemastery validator for {@link Config}; volatile so the merged settings service derives a live form. */
export const Config = Schema.object({
  pairingsPath: live(Schema.string()),
  noticesPath: live(Schema.string()),
  dispatchPath: live(Schema.string()),
  engagementsPath: live(Schema.string()),
  device: live(Schema.string()),
  participantName: live(Schema.string()),
  waitMs: live(Schema.number()),
  settleMs: live(Schema.number()),
  maxReconnects: live(Schema.number()),
  probeIntervalMs: live(Schema.number()),
  statusProbeTimeoutMs: live(Schema.number()),
  statusOfflineCacheMs: live(Schema.number()),
  remoteApprovals: live(Schema.boolean()),
})

/** Defaulted plain values the bridge closes over. */
export interface ResolvedConfig {
  pairingsPath?: string
  noticesPath?: string
  /** Durable dispatch handle/outbox path; defaults beside the notices file. */
  dispatchPath?: string
  /** Durable engagement journal path; defaults beside the dispatch outbox. */
  engagementsPath?: string
  device?: string
  participantName?: string
  waitMs?: number
  settleMs?: number
  maxReconnects?: number
  probeIntervalMs?: number
  statusProbeTimeoutMs?: number
  statusOfflineCacheMs?: number
  remoteApprovals?: boolean
}

/** Test seams: replace the carrier without touching a real socket. */
export interface BridgeDeps {
  /** `fetch` replacement for the unary envelope. */
  readonly fetch?: typeof fetch
  /** WebSocket factory for `peer/follow`. */
  readonly webSocket?: (url: string) => PeerWebSocket
  /** Receives a durable-repair hole; defaults to a context warning. */
  readonly onWarning?: (hole: PeerRepairHole) => void
  /** Receives compatibility warnings without stopping ordinary peer calls. */
  readonly onCompatibilityWarning?: (message: string) => void
  /** Delivers one engagement notice into the caller session; tests replace it. */
  readonly deliverNotice?: (agent: Agent, text: string) => boolean
  /** Bridge lifetime signal; tests can abort it to simulate unload. */
  readonly bridgeSignal?: AbortSignal
}

const DEFAULT_WAIT_MS = 300_000
/** Idle interval before the follow probes a silent host; 0 disables the probe. */
const DEFAULT_PROBE_INTERVAL_MS = 30_000
/** Deadline for one reachability probe; a host that cannot answer this stays "unreachable". */
const HOST_PROBE_TIMEOUT_MS = 4_000
/** How often a dispatch watcher looks for a disconnected stick (in-process, no traffic). */
const STICK_POLL_MS = 1_000
/** Longest pause between two attempts on a stick whose link keeps failing. */
const MAX_STICK_RETRY_MS = 30_000
/** How long peer_result waits for an outcome after a stick came back. */
const RESULT_REFRESH_MS = 2_000
/** Bounded wait for a replaced turn to become idle before sending the new message. */
const REPLACE_IDLE_TIMEOUT_MS = 30_000
/** Poll interval while waiting for a replaced turn to become idle. */
const REPLACE_IDLE_POLL_MS = 100
/** Host session-list page size used while searching. */
const FIND_PAGE_SIZE = 100
/** Maximum host session-list pages one search walks before reporting a cut-short search. */
const FIND_MAX_PAGES = 20
/** Settlements that prove how the remote turn ended. */
const SETTLED_KINDS: ReadonlySet<string> = new Set(['completed', 'cancelled', 'interrupted', 'budget', 'max-tokens', 'blocked', 'failed'])
/** Per-device connect/handshake budget for the peer_status device list. */
const DEFAULT_STATUS_PROBE_TIMEOUT_MS = 3_000
/** How long a device that did answer may take to finish its part of a listing. */
const DEVICE_WORK_TIMEOUT_MS = 30_000
/** How long a peer_status offline probe result stays cached. */
const DEFAULT_STATUS_OFFLINE_CACHE_MS = 30_000
const MAX_MESSAGE_CHARS = 100_000
/** Cap on concurrent ask-surfacing tasks per follow; a frame waits at the cap. */
const MAX_SURFACE_TASKS = 4
/** How long a paused approval card is watched for settlement elsewhere. */
const PAUSED_ASK_WATCH_MS = 10 * 60 * 1000
/** Local (in-process) target endpoint identity and aliases. */
const LOCAL_ENDPOINT = 'local://self'
const LOCAL_PAIRING = Symbol('dsh.enpoi.peerBridge.localTarget')
/** Local targets registered per pairings document path. */
const localTargets = new Map<string, LocalTarget>()
/** Last successful contact per endpoint (ISO time), used for `device_offline.lastSeen`. */
const lastSeenByEndpoint = new Map<string, string>()

/** Whether an alias names this host's own harness rather than a paired device. */
function isLocalAlias(alias: string): boolean {
  const lowered = alias.toLowerCase()
  return lowered === 'self' || lowered === 'local'
}

/** Record one successful call for `lastSeen` reporting. */
function noteContact(endpoint: string): void {
  lastSeenByEndpoint.set(endpoint, new Date().toISOString())
}

/** Completion notification payload emitted as the cordis `peer/session-changed` event. */
export interface PeerSessionChange {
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

/** Map a settlement kind to the normalized completion status a hub consumes. */
function sessionChangedStatus(kind: string): string {
  if (kind === 'completed') return 'completed'
  if (kind === 'waiting-approval') return 'waiting_for_user'
  if (kind === 'cancelled') return 'cancelled'
  if (kind === 'interrupted') return 'interrupted'
  if (kind === 'failed') return 'failed'
  return kind
}

/** Failure value the tools return instead of throwing into the model turn. */
interface ToolFailure {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly message: string
    readonly endpoint?: string
    readonly hint?: string
  }
}

interface AskBridgeRecord extends AskRecord {
  readonly summary: string
  answerRequestId?: string
  /** Aborts only this ask's locally surfaced card when the remote ask settles elsewhere. */
  readonly card: AbortController
  /** Set when the remote state first showed the ask gone while its card was open. */
  withdrawn?: boolean
}

/**
 * Mount the bridge tools.
 * @param ctx - owning context.
 * @param config - optional plugin configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const resolved = plainConfig(config) as ResolvedConfig
  try {
    registerTools(ctx, resolved)
  } catch (error) {
    // A bridge failure must never take the loader down; the reason stays visible.
    ctx.logger?.error(`enpoi-peer-bridge: tools not registered: ${errorText(error)}`)
  }
}

/**
 * Register the eight bridge tools.
 * @param ctx - context providing `tools` (and optionally `approval`).
 * @param config - plugin configuration.
 * @param deps - carrier replacements for tests.
 */
export function registerTools(ctx: Context, config: ResolvedConfig, deps: BridgeDeps = {}): void {
  const pairingsPath = config.pairingsPath ?? defaultPairingsPath()
  registerStickTargetResolver(pairingsPath, ctx)
  registerConnectionsStoreResolver(pairingsPath, ctx)
  const localTarget: LocalTarget = {
    endpoint: LOCAL_ENDPOINT,
    service: () => {
      try {
        return (ctx as unknown as { get?: (key: string) => unknown }).get?.('peerService') as LocalPeerService | undefined
      } catch {
        return undefined
      }
    },
    device: () => {
      const named = localTarget.service()?.pairings?.device?.()
      if (config.device !== undefined && config.device !== '') return config.device
      return typeof named === 'string' && named !== '' ? named : 'local'
    },
    namespace: (namespace: string) => {
      try {
        const get = (ctx as unknown as { get?: (key: string) => unknown }).get
        if (typeof get !== 'function') return undefined
        if (namespace === 'sideChat') {
          const direct = get.call(ctx, 'sideChat') ?? get.call(ctx, 'sideChatService')
          if (direct !== null && typeof direct === 'object') return direct as Record<string, unknown>
        }
        const remote = get.call(ctx, 'remote') as Record<string, unknown> | undefined
        const value = remote?.[namespace]
        return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
      } catch {
        return undefined
      }
    },
  }
  localTargets.set(pairingsPath, localTarget)
  const emitSessionChanged = (change: PeerSessionChange): void => {
    try {
      (ctx as unknown as { emit?: (event: string, data: unknown) => void }).emit?.('peer/session-changed', change)
    } catch {
      // A listener must never break a settled peer tool call.
    }
  }
  const noticesPath = config.noticesPath ?? defaultNoticesPath(dirname(pairingsPath))
  const waitMs = config.waitMs ?? DEFAULT_WAIT_MS
  const settleMs = config.settleMs ?? DEFAULT_SETTLE_QUIET_MS
  const probeIntervalMs = config.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
  const statusProbeTimeoutMs = config.statusProbeTimeoutMs ?? DEFAULT_STATUS_PROBE_TIMEOUT_MS
  const statusOfflineCacheMs = config.statusOfflineCacheMs ?? DEFAULT_STATUS_OFFLINE_CACHE_MS
  const statusOfflineCache = new Map<string, OfflineProbeEntry>()
  const deviceProbeOptions: DeviceProbeOptions = {
    probeTimeoutMs: statusProbeTimeoutMs,
    offlineCacheMs: statusOfflineCacheMs,
    offlineCache: statusOfflineCache,
  }
  const remoteApprovals = config.remoteApprovals ?? true
  // Background dispatches are durable: a bridge reload or Host restart must
  // keep peer_result serving and still deliver the settlement notice, so the
  // handle/outbox lives under $DSH_HOME beside the ask notices, bounded.
  const dispatchPath = config.dispatchPath ?? defaultDispatchPath(dirname(pairingsPath))
  const dispatches = loadDispatches(dispatchPath)
  const persistDispatches = (): void => { saveDispatches(dispatchPath, dispatches) }
  const engagementsPath = config.engagementsPath ?? join(dirname(dispatchPath), 'engagements.json')
  const engagements = loadEngagements(engagementsPath)
  const persistEngagements = (): void => { saveEngagements(engagementsPath, engagements) }
  /** Engagement lifecycle for one durable dispatch row (also used on resume). */
  const dispatchEngagement = (record: DispatchRecord, agent: Agent | undefined) =>
    (event: RunEngagementEvent): void => {
      const key = engagementKey({
        ...(record.callerSessionId === undefined ? {} : { callerSessionId: record.callerSessionId }),
        alias: record.alias,
        ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
        requestId: record.requestId ?? record.handle,
      })
      let entry = engagements.get(key)
      if (event.type === 'open') {
        if (entry !== undefined && engagementOpen(entry) && entry.sessionId === event.sessionId) return
        entry = openEngagement(engagements, {
          ...(record.callerSessionId === undefined ? {} : { callerSessionId: record.callerSessionId }),
          alias: record.alias,
          sessionId: event.sessionId,
          requestId: record.requestId ?? record.handle,
          handle: record.handle,
        }, 'dispatch')
        persistEngagements()
        return
      }
      if (event.type === 'notice') {
        if (entry !== undefined && appendEngagementNotice(entry, event.notice)) {
          deliver(agent, interimNoticeText(record.alias, record.sessionId, event.notice))
          persistEngagements()
        }
        return
      }
      if (entry !== undefined && closeEngagement(entry, event.settlement)) {
        record.settlement = event.settlement.kind
        persistEngagements()
      }
    }
  const deliver = (agent: Agent | undefined, text: string): boolean => {
    if (agent === undefined) return false
    if (effectiveDeps.deliverNotice !== undefined) return effectiveDeps.deliverNotice(agent, text)
    try {
      placePeerNotice(agent, text)
      return true
    } catch {
      return false
    }
  }
  const rememberDispatch = (record: DispatchRecord): void => {
    dispatches.set(record.handle, record)
    if (dispatches.size > 50) {
      for (const [handle, candidate] of dispatches) {
        if (candidate.status === 'running') continue
        dispatches.delete(handle)
        if (dispatches.size <= 50) break
      }
    }
    persistDispatches()
  }
  const effectiveDeps: BridgeDeps = {
    ...deps,
    onWarning: deps.onWarning ?? ((hole: PeerRepairHole): void => {
      ctx.logger?.warn?.(`enpoi-peer-bridge: peer follow history hole [${String(hole.from)}, ${String(hole.to)}) — records in that range are missing locally`)
    }),
    onCompatibilityWarning: deps.onCompatibilityWarning ?? ((message: string): void => {
      ctx.logger?.warn?.(`enpoi-peer-bridge: ${message}`)
    }),
  }
  // Unloading the bridge stops its watchers and leaves their rows `running`,
  // so the next load follows them again.
  const closed = new AbortController()
  if (deps.bridgeSignal !== undefined) {
    if (deps.bridgeSignal.aborted) closed.abort()
    else deps.bridgeSignal.addEventListener('abort', () => { closed.abort() }, { once: true })
  }
  const askCards = new LocalAskCards()
  ;(ctx as unknown as { effect?: (run: () => () => void, label: string) => unknown })
    .effect?.(() => () => { closed.abort() }, 'enpoi-peer-bridge: dispatch watchers')

  /** Wait for a stick's link. False when its access ended or the deadline passed. */
  const waitForStick = async (stickId: string, deadline: number): Promise<boolean> => {
    while (!closed.signal.aborted && Date.now() < deadline) {
      const { state } = stickTargetLink(pairingsPath, stickId)
      if (state === 'online') return true
      if (state === 'gone') return false
      await delay(STICK_POLL_MS, closed.signal)
    }
    return false
  }

  /**
   * Follow one dispatch to its outcome. This is the only writer of a running
   * row. For a USB stick a lost link is not an outcome: the watcher waits for
   * the PC and follows the same request again with the new link's credential.
   * @param record - durable dispatch row.
   * @param windowMs - overall bound.
   * @param first - the task to send; absent when the turn was already admitted.
   */
  const watchDispatch = async (
    record: DispatchRecord,
    windowMs: number,
    first?: {
      readonly message: string
      readonly hopCount?: number
      readonly mode?: 'queue' | 'steer' | 'replace'
      readonly existingRoute?: { readonly provider?: string; readonly model?: string; readonly chain?: string; readonly reasoningEffort?: string }
    },
  ): Promise<void> => {
    if (record.requestId === undefined) return
    const { stickId } = record
    const deadline = Date.now() + windowMs
    const onEngagement = dispatchEngagement(record, record.caller)
    const base: AskRunOptions = {
      pairingsPath,
      noticesPath,
      waitMs: windowMs,
      settleMs,
      probeIntervalMs,
      remoteApprovals,
      config,
      signal: closed.signal,
      askCards,
      ...(record.caller === undefined ? {} : { agent: record.caller }),
      alias: stickId ?? record.alias,
      message: '',
      ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
      createRouting: {},
      allowCreate: false,
      requestId: record.requestId,
      onEngagement,
      onSessionChanged: (change) => { emitSessionChanged({ ...change, alias: record.alias }) },
      deps: effectiveDeps,
    }
    const resume: AskRunOptions = { ...base, resume: record.requestId }
    let options = first === undefined ? resume : { ...base, ...first }
    let retryMs = 500
    const finish = (status: DispatchRecord['status'], settlement: string, outcome: Pick<DispatchRecord, 'result' | 'error'>): void => {
      record.status = status
      record.settlement = settlement
      record.settledAt = Date.now()
      record.result = outcome.result
      record.error = outcome.error
      record.caller ??= liveCaller(record)
      persistDispatches()
      deliverDispatchNotice(record, persistDispatches)
    }
    for (;;) {
      if (stickId !== undefined && !(await waitForStick(stickId, deadline))) {
        if (closed.signal.aborted) return
        const message = 'The connection to the PC was lost and the outcome is unknown. The task may still have finished there. '
          + 'If the PC connects again, peer_result can fetch the outcome.'
        const settlement: PeerSettlement = { kind: 'target-unreachable', summary: message }
        onEngagement({ type: 'settle', settlement })
        const error = { code: 'peer/result-unknown', message }
        emitSessionChanged({
          alias: record.alias,
          ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
          requestId: record.requestId,
          status: sessionChangedStatus(settlement.kind),
          settlement: settlement.kind,
          error,
          at: new Date().toISOString(),
        })
        finish('unknown', settlement.kind, { error })
        return
      }
      const credential = stickId === undefined ? undefined : stickTargetLink(pairingsPath, stickId).credential
      let interim = false
      const isInterim = (result: unknown): boolean => {
        interim = closed.signal.aborted || (stickId !== undefined && isLinkLoss(
          result, deadline, stickTargetLink(pairingsPath, stickId).credential !== credential,
        ))
        return interim
      }
      let current: unknown
      let thrown: ToolFailure['error'] | undefined
      try {
        current = await runAsk(ctx, {
          ...options,
          isInterim,
          ...(stickId === undefined ? {} : { waitMs: Math.max(1, deadline - Date.now()) }),
        })
      } catch (error) {
        thrown = failureFrom(error, record.alias).error
        isInterim({ error: thrown })
      }
      if (closed.signal.aborted) return
      const shaped = narrow(current)
      if (interim) {
        // Before the host confirmed the prompt, the same request id is sent
        // again; its receipt keeps the task from running twice.
        if (shaped.admitted === true) options = resume
        await delay(retryMs, closed.signal)
        retryMs = Math.min(retryMs * 2, MAX_STICK_RETRY_MS)
        continue
      }
      if (thrown !== undefined) {
        finish('failed', classifyPeerSettlement({ error: thrown }).kind, { error: thrown })
        return
      }
      const settlement = classifyPeerSettlement(current)
      if (settlement.kind === 'waiting-approval') {
        if (Date.now() < deadline) {
          options = resume
          await delay(1_000, closed.signal)
          continue
        }
        // The overall dispatch bound elapsed while an ask was still parked:
        // that is an ask timeout, not an open window.
        const timedOut: PeerSettlement = { kind: 'ask-timeout', summary: 'the remote ask did not settle before the dispatch deadline' }
        onEngagement({ type: 'settle', settlement: timedOut })
        finish('failed', timedOut.kind, { result: current })
        return
      }
      finish(SETTLED_KINDS.has(settlement.kind) ? 'settled' : 'failed', settlement.kind, { result: current })
      return
    }
  }

  /** The caller Agent when its session is loaded in this process. */
  const liveCaller = (record: DispatchRecord): Agent | undefined => {
    if (record.callerSessionId === undefined) return undefined
    const agents = (ctx as unknown as { get?: (key: string) => unknown }).get?.('agents') as
      | { get?: (id: string) => Agent | undefined } | undefined
    return agents?.get?.(record.callerSessionId)
  }
  registerPeerDebugTool(ctx, config, deps)

  // Native remote-execution tools (peer.exec.*) ride the same pairing document
  // and carrier; they are a self-contained module registered here.
  registerRemoteExecTools(ctx, {
    pairingsPath,
    ...(config.device === undefined ? {} : { device: config.device }),
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
  }, { ...effectiveDeps, askCards, bridgeSignal: deps.bridgeSignal ?? closed.signal })

  // Remote device administration tools (peer.admin.*): info, two-phase
  // update, and graceful restart for paired devices plus `self`, in a
  // self-contained module like remote exec.
  registerPeerAdminTools(ctx, {
    pairingsPath,
    ...(config.device === undefined ? {} : { device: config.device }),
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
  }, effectiveDeps)

  // Device control tools (device_list/pending/approve/refuse/revoke/sharing/mode).
  registerDeviceTools(ctx, {
    pairingsPath,
    ...(config.device === undefined ? {} : { device: config.device }),
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
  }, effectiveDeps)

  ctx.tools.register({
    name: 'peer_status',
    annotations: { readOnlyHint: true },
    description: [
      'Handshake with a paired peer device and read its session latch: host identity, capabilities,',
      'exposure, target session id, execution state (latch, active descendants, pending remote asks),',
      'normalized status (idle/running/waiting_for_user/failed), last assistant text, pending question,',
      'and current model. Use it before peer_ask to confirm the peer and the session are reachable.',
      'The alias names the pairing (the member device in the fleet convention) and is the same string',
      'on both devices — it is NOT the target host name. Use alias "self" (or "local") for THIS host.',
      'With no alias or device it lists the known devices (id, name, online, workspaces, lastSeen).',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias from the caller-role entries, or "self"/"local" for this host. Omit with device for the device list.' },
        device: { type: 'string', description: 'Alias OR device name form of `alias` (same semantics; compatibility).' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          peer: { type: 'string' },
          endpoint: { type: 'string' },
          device: { type: 'string' },
          host: {
            type: 'object',
            additionalProperties: false,
            properties: {
              device: { type: 'string' },
              harnessVersion: { type: 'string' },
              protocolVersion: { type: 'number' },
              instanceId: { type: 'string' },
              schemaDigest: { type: 'string' },
              methodsDigest: { type: 'string' },
              capabilities: { type: 'array', items: { type: 'string' } },
            },
            required: ['device', 'harnessVersion', 'protocolVersion', 'capabilities'],
          },
          exposure: { type: 'string' },
          sessionId: { type: 'string' },
          bound: { type: 'boolean' },
          latch: { type: 'string' },
          latchSource: { type: 'string' },
          status: { type: 'string' },
          lastAssistantText: { type: 'string' },
          pendingQuestion: questionSchema(),
          activeDescendants: { type: 'number' },
          descendantsExact: { type: 'boolean' },
          stopIntent: stopIntentSchema(),
          model: { type: 'string' },
          lastTurnEnd: { type: 'string' },
          pendingAsks: { type: 'array', items: { type: 'string' } },
          devices: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                alias: { type: 'string' },
                online: { type: 'boolean' },
                local: { type: 'boolean' },
                workspaces: { type: 'array', items: { type: 'string' } },
                lastSeen: { type: 'string' },
                error: failureSchema(),
              },
              required: ['id', 'name', 'online'],
            },
          },
          note: { type: 'string' },
          identity: deviceIdentitySchema(),
          snapshot: deviceSnapshotSchema(),
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderStatus(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const targetRaw = typeof request.alias === 'string' && request.alias !== ''
        ? request.alias
        : typeof request.device === 'string' && request.device !== '' ? request.device : undefined
      if (targetRaw === undefined) {
        return await listDevicesStatus(pairingsPath, config, effectiveDeps, deviceProbeOptions)
      }
      const alias = requireAlias(targetRaw)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      const selfTarget = isLocalAlias(alias)
      const workerHost = config.device ?? (document.device !== '' ? document.device : localDeviceNameOf(pairingsPath, config, document))
      try {
        const handshake = await client.handshake()
        warnAskCapabilities(handshake, effectiveDeps, ['stop-intent'])
        let bound = pairing.remoteSessionId !== undefined
        let stateValue: Awaited<ReturnType<PeerClient['state']>> | undefined
        try {
          stateValue = await client.state(targetOf(pairing))
          bound = true
        } catch (error) {
          if (!(error instanceof PeerBridgeError) || (error.code !== 'peer/not-paired' && error.code !== 'peer/not-found')) throw error
          bound = false
        }
        const state = stateValue?.state
        const pendingAsks = state?.pendingAsks ?? []
        let transcriptStatus: string | undefined
        let lastAssistantText: string | undefined
        let pendingQuestion: Record<string, unknown> | undefined
        if (handshake.capabilities.includes('transcript-tail') && bound) {
          try {
            const transcript = narrow(await client.transcript({ target: targetOf(pairing) }))
            if (typeof transcript.status === 'string') transcriptStatus = transcript.status
            if (typeof transcript.lastAssistantText === 'string') lastAssistantText = transcript.lastAssistantText
            if (transcript.pendingQuestion !== undefined) pendingQuestion = narrow(transcript.pendingQuestion)
          } catch {
            // An older or restricted host falls back to the latch-derived status.
          }
        }
        const status = transcriptStatus ?? statusFromLatch(state?.latch ?? 'idle', pendingAsks, state?.lastTurnEnd?.reason)
        if (pendingQuestion === undefined) pendingQuestion = pendingQuestionOf(pendingAsks)
        const identity = selfTarget
          ? localDeviceIdentity(workerHost, alias)
          : remoteDeviceIdentity({
            workerHost,
            targetAlias: alias,
            targetDevice: handshake.hostDevice ?? pairing.peer,
            source: 'peer.handshake',
          })
        const snapshot = selfTarget
          ? localPeerDeviceSnapshot(ctx, effectiveDeps, identity, {
            capabilities: handshake.capabilities,
            harnessVersion: handshake.harnessVersion,
            ...(state?.latch === undefined ? {} : { sessionLatch: state.latch }),
          })
          : remotePeerDeviceSnapshot({
            identity,
            online: true,
            capabilities: handshake.capabilities,
            ...(state?.latch === undefined ? {} : { sessionLatch: state.latch }),
          })
        return {
          ok: true,
          alias,
          peer: targetNameOf(pairing),
          endpoint: endpointDescriptionOf(pairing),
          identity,
          snapshot,
          host: {
            device: handshake.hostDevice,
            harnessVersion: handshake.harnessVersion,
            protocolVersion: handshake.protocolVersion,
            instanceId: handshake.instanceId,
            schemaDigest: handshake.schemaDigest,
            ...(handshake.methodsDigest === undefined ? {} : { methodsDigest: handshake.methodsDigest }),
            capabilities: [...handshake.capabilities],
          },
          exposure: stateValue?.target.exposure ?? pairing.exposure ?? 'unknown',
          sessionId: stateValue?.target.sessionId ?? pairing.remoteSessionId ?? '',
          bound,
          latch: state?.latch ?? 'unknown',
          latchSource: state?.source ?? 'unknown',
          status,
          ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
          ...(pendingQuestion === undefined ? {} : { pendingQuestion }),
          activeDescendants: state?.activeDescendants ?? 0,
          descendantsExact: state?.descendantsExact ?? false,
          ...(state?.stopIntent === undefined ? {} : { stopIntent: state.stopIntent }),
          model: state?.model === undefined ? '' : modelLabel(state.model),
          lastTurnEnd: state?.lastTurnEnd === undefined ? '' : `turn ${String(state.lastTurnEnd.turn)} ${state.lastTurnEnd.reason}`,
          pendingAsks: pendingAsks.map(askSummary),
          note: bound
            ? ''
            : 'alias is not bound to a session and the pairing pins no remoteSessionId — peer_ask creates one when the host pairing has a create block',
        }
      } catch (error) {
        const identity = selfTarget
          ? localDeviceIdentity(workerHost, alias)
          : remoteDeviceIdentity({
            workerHost,
            targetAlias: alias,
            targetDevice: pairing.peer,
            source: 'peer.handshake',
          })
        return {
          ...failureFrom(error, pairing.endpoint),
          alias,
          identity,
          snapshot: remotePeerDeviceSnapshot({ identity, online: false }),
        }
      }
    },
  })

  ctx.tools.register({
    name: 'peer_sessions',
    annotations: { readOnlyHint: true },
    description: [
      'List remote sessions on paired devices. Target any paired device by its alias OR its device name',
      '(e.g. "my-desktop"); with no target it walks every caller-role pairing (N devices). On hosts that',
      'advertise session-discovery this returns the host\'s own sessions the pairing is allowed to see —',
      'human UI sessions included, with title, agent preset, model, cwd/workspace, running state, last',
      'activity, and observed participants — filtered by `query` and paginated with `cursor`/`limit`.',
      'Call peer_ask with sessionId to attach and prompt one of these. On older hosts it falls back to the',
      'bound-session listing (alias plus pinned/remoteSessionId). Read-only; an unreachable host is that',
      'device\'s row error.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias OR device name to list. Omit to list every paired device.' },
        alias: { type: 'string', description: 'Alias form of `device` (kept for compatibility).' },
        query: { type: 'string', description: 'Case-insensitive filter over title, cwd, workspace, preset, and session id.' },
        archived: { type: 'boolean', description: 'When true, include archived chats (left out by default).' },
        includeArchived: { type: 'boolean', description: 'Alias of `archived`.' },
        cursor: { type: 'string', description: 'Continuation cursor from a prior page (single-device listing).' },
        limit: { type: 'number', description: 'Rows for this page (default host page size).' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          access: { type: 'string' },
          nextCursor: { type: 'string' },
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string' },
                peer: { type: 'string' },
                endpoint: { type: 'string' },
                sessionId: { type: 'string' },
                remoteSessionId: { type: 'string' },
                exposure: { type: 'string' },
                title: { type: 'string' },
                agentPreset: { type: 'string' },
                model: { type: 'string' },
                cwd: { type: 'string' },
                workspace: { type: 'string' },
                running: { type: 'boolean' },
                bound: { type: 'boolean' },
                shared: { type: 'boolean' },
                latch: { type: 'string' },
                lastActivity: { type: 'string' },
                participants: { type: 'array', items: { type: 'string' } },
                summary: { type: 'string' },
                archived: { type: 'boolean' },
                error: failureSchema(),
              },
              required: ['alias', 'peer'],
            },
          },
          note: { type: 'string' },
          notes: { type: 'array', items: { type: 'string' } },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderSessions(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const filterRaw = typeof request.device === 'string' && request.device !== ''
        ? request.device
        : typeof request.alias === 'string' && request.alias !== '' ? request.alias : undefined
      const query = typeof request.query === 'string' && request.query.trim() !== '' ? request.query.trim() : undefined
      const includeArchived = request.archived === true || request.includeArchived === true
      const cursor = typeof request.cursor === 'string' && request.cursor !== '' ? request.cursor : undefined
      const limit = typeof request.limit === 'number' && Number.isSafeInteger(request.limit) && request.limit > 0
        ? request.limit
        : undefined
      let document: PairingDocument
      try {
        document = readPairingDocument(pairingsPath)
      } catch (error) {
        return { ok: false, device: '', sessions: [], error: badRequest(errorText(error)).error }
      }
      let targets: ListingTargets
      try {
        targets = listingTargets(pairingsPath, config, document, filterRaw)
      } catch (error) {
        return { ok: false, device: document.device, sessions: [], error: badRequest(errorText(error)).error }
      }
      const { dialable, offlineStickRows, deviceLabel } = targets
      const works = await Promise.all(dialable.map(async (pairing) => {
        const base = {
          alias: pairing.alias,
          peer: targetNameOf(pairing),
          endpoint: endpointDescriptionOf(pairing),
          exposure: pairing.exposure ?? '',
        }
        const errorRow = (error: ProbeFailure): Record<string, unknown> => ({
          ...base,
          sessionId: '',
          remoteSessionId: pairing.remoteSessionId ?? '',
          running: false,
          shared: false,
          participants: [],
          bound: false,
          summary: '',
          error,
        })
        const runProbe = async (signal?: AbortSignal, reached?: () => void): Promise<{
          readonly alias: string
          readonly rows: Record<string, unknown>[]
          readonly access?: string
          readonly nextCursor?: string
          readonly note?: string
        }> => {
          const client = makeClient(pairing, config, document.device, effectiveDeps)
          const handshake = await client.handshake(signal)
          reached?.()
          if (handshake.capabilities.includes('session-discovery')) {
            const archivedIds = isLocalPairing(pairing) ? localArchivedSessionIds(ctx) : undefined
            const targetRows = limit ?? 25
            const rows: Record<string, unknown>[] = []
            const seen = new Set<string>()
            let pageCursor = cursor
            let pages = 0
            let cutShort = false
            let access: string | undefined
            let nextCursor: string | undefined
            for (;;) {
              if (pages >= FIND_MAX_PAGES) {
                cutShort = true
                break
              }
              pages += 1
              const page = await client.sessions({
                alias: dialAlias(pairing),
                ...(query === undefined ? {} : { query }),
                ...(pageCursor === undefined ? {} : { cursor: pageCursor }),
                ...(limit === undefined ? {} : { limit }),
              }, signal)
              if (access === undefined && page.access !== undefined) access = page.access
              nextCursor = page.nextCursor
              for (const entry of page.sessions) {
                if (seen.has(entry.sessionId)) continue
                seen.add(entry.sessionId)
                const entryRecord = narrow(entry)
                const archivedKnown = archivedIds !== undefined || typeof entryRecord.archived === 'boolean'
                const archived = archivedIds?.has(entry.sessionId) === true || entryRecord.archived === true
                if (archivedKnown && archived && !includeArchived) continue
                if (rows.length >= targetRows) {
                  cutShort = true
                  break
                }
                rows.push({
                  ...base,
                  sessionId: entry.sessionId,
                  remoteSessionId: pairing.remoteSessionId ?? (entry.bound ? entry.sessionId : ''),
                  exposure: handshake.capabilities.includes('session-discovery') ? base.exposure : base.exposure,
                  ...(entry.title === undefined ? {} : { title: entry.title }),
                  ...(entry.agentPreset === undefined ? {} : { agentPreset: entry.agentPreset }),
                  ...(entry.model === undefined ? {} : { model: modelLabel(entry.model) }),
                  ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
                  ...(entry.workspaceTitle === undefined && entry.workspaceId === undefined ? {} : { workspace: entry.workspaceTitle ?? entry.workspaceId }),
                  running: entry.running,
                  bound: entry.bound,
                  shared: entry.shared,
                  ...(archivedKnown ? { archived } : {}),
                  ...(entry.latch === undefined ? {} : { latch: entry.latch }),
                  lastActivity: new Date(entry.lastActivity).toISOString(),
                  participants: entry.participants.map(participant => participant.name === undefined ? participant.kind : `${participant.kind}:${participant.name}${participant.device === undefined ? '' : `@${participant.device}`}`),
                  summary: `${entry.running ? 'running' : (entry.latch ?? 'idle')}${entry.shared ? ' · shared' : ''}${entry.bound ? ' · bound' : ''}${archivedKnown && archived ? ' · archived' : ''}`,
                })
              }
              if (rows.length >= targetRows) break
              if (page.nextCursor === undefined) break
              pageCursor = page.nextCursor
            }
            if (rows.length === 0 && nextCursor === undefined) {
              rows.push({ ...base, sessionId: '', remoteSessionId: '', bound: false, running: false, shared: false, participants: [], summary: 'no visible sessions' })
            }
            return {
              alias: pairing.alias,
              rows,
              ...(access === undefined ? {} : { access }),
              ...(nextCursor === undefined ? {} : { nextCursor }),
              ...(cutShort ? { note: `listing stopped after ${String(pages)} pages; more sessions may exist` } : {}),
            }
          }
          warnAskCapabilities(handshake, effectiveDeps, ['session-discovery'])
          const listed = await client.list({}, signal)
          const entry = listed.pairings.find(candidate => candidate.alias === dialAlias(pairing))
          return {
            alias: pairing.alias,
            rows: [{
              ...base,
              sessionId: entry?.sessionId ?? '',
              remoteSessionId: pairing.remoteSessionId ?? entry?.sessionId ?? '',
              exposure: entry?.exposure ?? base.exposure,
              bound: entry?.bound ?? false,
              running: false,
              shared: false,
              participants: [],
              ...(entry?.latch === undefined ? {} : { latch: entry.latch }),
              ...(entry?.lastActivity === undefined ? {} : { lastActivity: new Date(entry.lastActivity).toISOString() }),
              summary: entry === undefined ? 'the host lists no pairing under this alias' : entry.summary,
            }],
          }
        }
        if (filterRaw !== undefined) {
          try {
            return await runProbe(undefined)
          } catch (error) {
            return { alias: pairing.alias, rows: [errorRow(failureFrom(error, pairing.endpoint).error as ProbeFailure)] }
          }
        }
        const outcome = await probePairingWithinBudget(pairing, deviceProbeOptions, runProbe)
        return outcome.ok ? outcome.value : { alias: pairing.alias, rows: [errorRow(outcome.error)] }
      }))
      const sessions: Record<string, unknown>[] = []
      let access: string | undefined
      let nextCursor: string | undefined
      const notes: string[] = []
      for (const work of works) {
        if (access === undefined && work.access !== undefined) access = work.access
        if (dialable.length === 1 && nextCursor === undefined && work.nextCursor !== undefined) nextCursor = work.nextCursor
        if (work.note !== undefined) notes.push(`${work.alias}: ${work.note}`)
        sessions.push(...work.rows)
      }
      sessions.push(...offlineStickRows)
      const fallbackNote = notes.length > 0
        ? undefined
        : dialable.length > 1 && nextCursor === undefined
          ? 'pagination cursor is per-device; target one device to page a long listing'
          : sessions.length === 0 ? 'no paired devices and no sessions on this host' : undefined
      return {
        ok: true,
        device: deviceLabel,
        ...(access === undefined ? {} : { access }),
        sessions,
        ...(nextCursor === undefined ? {} : { nextCursor }),
        ...(notes.length === 0 ? {} : { note: notes.join('; '), notes }),
        ...(fallbackNote === undefined ? {} : { note: fallbackNote }),
      }
    },
  })

  ctx.tools.register({
    name: 'peer_find',
    annotations: { readOnlyHint: true },
    description: [
      'Find the remote Session your human intends on a paired device. This is peer_sessions narrowed to a',
      'decision: search the host\'s visible Sessions by `query` (title, cwd, workspace, preset, session id)',
      'and optionally `running`, then attach with peer_ask sessionId or create a fresh one with peer_create.',
      'Access follows the pair exposure: debug/user pairs see every Session, answer-only pairs only shared',
      'ones. Read-only.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias OR device name to search. Omit to search every paired device.' },
        alias: { type: 'string', description: 'Alias form of `device` (compatibility).' },
        query: { type: 'string', description: 'Case-insensitive filter over title, cwd, workspace, preset, and session id.' },
        title: { type: 'string', description: 'Case-insensitive filter over the session title.' },
        workspace: { type: 'string', description: 'Case-insensitive filter over workspace title, workspace id, or cwd.' },
        preset: { type: 'string', description: 'Case-insensitive filter over the agent preset.' },
        content: { type: 'string', description: 'Search message content where the target supports it (local session search; remote hosts that advertise session-search).' },
        message: { type: 'string', description: 'Alias of `content`.' },
        running: { type: 'boolean', description: 'When true, return only Sessions that are running right now.' },
        archived: { type: 'boolean', description: 'When true, include archived chats (left out by default).' },
        includeArchived: { type: 'boolean', description: 'Alias of `archived`.' },
        limit: { type: 'number', description: 'Maximum rows per device (host page limit, at most 100).' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          device: { type: 'string' },
          access: { type: 'string' },
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string' },
                peer: { type: 'string' },
                endpoint: { type: 'string' },
                sessionId: { type: 'string' },
                remoteSessionId: { type: 'string' },
                exposure: { type: 'string' },
                title: { type: 'string' },
                agentPreset: { type: 'string' },
                model: { type: 'string' },
                cwd: { type: 'string' },
                workspace: { type: 'string' },
                running: { type: 'boolean' },
                bound: { type: 'boolean' },
                shared: { type: 'boolean' },
                latch: { type: 'string' },
                lastActivity: { type: 'string' },
                participants: { type: 'array', items: { type: 'string' } },
                summary: { type: 'string' },
                archived: { type: 'boolean' },
                error: failureSchema(),
              },
              required: ['alias', 'peer'],
            },
          },
          note: { type: 'string' },
          notes: { type: 'array', items: { type: 'string' } },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderSessions(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const filterRaw = typeof request.device === 'string' && request.device !== ''
        ? request.device
        : typeof request.alias === 'string' && request.alias !== '' ? request.alias : undefined
      const query = typeof request.query === 'string' && request.query.trim() !== '' ? request.query.trim() : undefined
      const titleFilter = nonEmptyTextOf('title', request.title)
      if (titleFilter !== undefined && !titleFilter.ok) return badRequest(titleFilter.message)
      const workspaceFilter = nonEmptyTextOf('workspace', request.workspace)
      if (workspaceFilter !== undefined && !workspaceFilter.ok) return badRequest(workspaceFilter.message)
      const presetFilter = nonEmptyTextOf('preset', request.preset)
      if (presetFilter !== undefined && !presetFilter.ok) return badRequest(presetFilter.message)
      const contentFilter = nonEmptyTextOf('content', request.content) ?? nonEmptyTextOf('message', request.message)
      if (contentFilter !== undefined && !contentFilter.ok) return badRequest(contentFilter.message)
      const runningOnly = request.running === true
      const includeArchived = request.archived === true || request.includeArchived === true
      const limit = typeof request.limit === 'number' && Number.isSafeInteger(request.limit) && request.limit > 0
        ? request.limit
        : undefined
      let document: PairingDocument
      try {
        document = readPairingDocument(pairingsPath)
      } catch (error) {
        return { ok: false, device: '', sessions: [], error: badRequest(errorText(error)).error }
      }
      let targets: ListingTargets
      try {
        targets = listingTargets(pairingsPath, config, document, filterRaw)
      } catch (error) {
        return { ok: false, device: document.device, sessions: [], error: badRequest(errorText(error)).error }
      }
      const { dialable, offlineStickRows, deviceLabel } = targets
      const works = await Promise.all(dialable.map(async (pairing) => {
        const base = { alias: pairing.alias, peer: targetNameOf(pairing), endpoint: endpointDescriptionOf(pairing), exposure: pairing.exposure ?? '' }
        const errorRow = (error: ProbeFailure): Record<string, unknown> => ({
          ...base,
          sessionId: '',
          remoteSessionId: pairing.remoteSessionId ?? '',
          running: false,
          shared: false,
          participants: [],
          bound: false,
          summary: '',
          error,
        })
        const runProbe = async (signal?: AbortSignal, reached?: () => void): Promise<{ readonly alias: string; readonly rows: Record<string, unknown>[]; readonly access?: string; readonly note?: string }> => {
          const client = makeClient(pairing, config, document.device, effectiveDeps)
          const handshake = await client.handshake(signal)
          reached?.()
          if (!handshake.capabilities.includes('session-discovery')) {
            if (contentFilter?.ok === true) {
              return { alias: pairing.alias, rows: [errorRow({ code: 'peer/capability-missing', message: 'content search not available on this target' })] }
            }
            const listed = await client.list({}, signal)
            const entry = listed.pairings.find(candidate => candidate.alias === dialAlias(pairing))
            if (runningOnly) return { alias: pairing.alias, rows: [] }
            return {
              alias: pairing.alias,
              rows: [{
                ...base,
                sessionId: entry?.sessionId ?? '',
                remoteSessionId: pairing.remoteSessionId ?? entry?.sessionId ?? '',
                exposure: entry?.exposure ?? base.exposure,
                bound: entry?.bound ?? false,
                running: false,
                shared: false,
                participants: [],
                ...(entry?.latch === undefined ? {} : { latch: entry.latch }),
                summary: entry?.summary ?? 'the host lists no pairing under this alias',
              }],
            }
          }
          let contentIds: ReadonlySet<string> | undefined
          if (contentFilter?.ok === true) {
            if (isLocalPairing(pairing)) {
              const found = await localSearchSessionIds(ctx, contentFilter.value)
              if ('failure' in found) return { alias: pairing.alias, rows: [errorRow(found.failure)] }
              contentIds = found.ids
            } else if (handshake.capabilities.includes('session-search')) {
              const found = narrow(await client.callNamespace('peer', 'searchSessions', { alias: dialAlias(pairing), query: contentFilter.value }, signal))
              const ids = Array.isArray(found.sessionIds) ? found.sessionIds as unknown[] : []
              contentIds = new Set(ids.filter((id): id is string => typeof id === 'string'))
            } else {
              return { alias: pairing.alias, rows: [errorRow({ code: 'peer/capability-missing', message: `content search not available on ${targetNameOf(pairing)}` })] }
            }
          }
          const archivedIds = isLocalPairing(pairing) ? localArchivedSessionIds(ctx) : undefined
          const targetRows = limit ?? FIND_PAGE_SIZE
          const rows: Record<string, unknown>[] = []
          const seen = new Set<string>()
          let cursor: string | undefined
          let pages = 0
          let cutShort = false
          let access: string | undefined
          for (;;) {
            if (pages >= FIND_MAX_PAGES) {
              cutShort = true
              break
            }
            pages += 1
            const page = await client.sessions({
              alias: dialAlias(pairing),
              ...(query === undefined ? {} : { query }),
              ...(cursor === undefined ? {} : { cursor }),
              limit: FIND_PAGE_SIZE,
            }, signal)
            if (access === undefined && page.access !== undefined) access = page.access
            for (const entry of page.sessions) {
              if (seen.has(entry.sessionId)) continue
              seen.add(entry.sessionId)
              const entryRecord = narrow(entry)
              const archivedKnown = archivedIds !== undefined || typeof entryRecord.archived === 'boolean'
              const archived = archivedIds?.has(entry.sessionId) === true || entryRecord.archived === true
              if (archivedKnown && archived && !includeArchived) continue
              if (runningOnly && !entry.running) continue
              if (titleFilter?.ok === true && !(entry.title ?? '').toLowerCase().includes(titleFilter.value.toLowerCase())) continue
              if (workspaceFilter?.ok === true) {
                const haystack = `${entry.workspaceTitle ?? ''} ${entry.workspaceId ?? ''} ${entry.cwd ?? ''}`.toLowerCase()
                if (!haystack.includes(workspaceFilter.value.toLowerCase())) continue
              }
              if (presetFilter?.ok === true && !(entry.agentPreset ?? '').toLowerCase().includes(presetFilter.value.toLowerCase())) continue
              if (contentIds !== undefined && !contentIds.has(entry.sessionId)) continue
              if (rows.length >= targetRows) {
                cutShort = true
                break
              }
              rows.push({
                ...base,
                sessionId: entry.sessionId,
                remoteSessionId: pairing.remoteSessionId ?? (entry.bound ? entry.sessionId : ''),
                ...(entry.title === undefined ? {} : { title: entry.title }),
                ...(entry.agentPreset === undefined ? {} : { agentPreset: entry.agentPreset }),
                ...(entry.model === undefined ? {} : { model: modelLabel(entry.model) }),
                ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
                ...(entry.workspaceTitle === undefined && entry.workspaceId === undefined ? {} : { workspace: entry.workspaceTitle ?? entry.workspaceId }),
                running: entry.running,
                bound: entry.bound,
                shared: entry.shared,
                ...(archivedKnown ? { archived } : {}),
                ...(entry.latch === undefined ? {} : { latch: entry.latch }),
                lastActivity: new Date(entry.lastActivity).toISOString(),
                participants: entry.participants.map(participant => participant.name === undefined ? participant.kind : `${participant.kind}:${participant.name}${participant.device === undefined ? '' : `@${participant.device}`}`),
                summary: `${entry.running ? 'running' : (entry.latch ?? 'idle')}${entry.shared ? ' · shared' : ''}${entry.bound ? ' · bound' : ''}${archivedKnown && archived ? ' · archived' : ''}`,
              })
            }
            if (rows.length >= targetRows) {
              if (page.nextCursor !== undefined) cutShort = true
              break
            }
            if (page.nextCursor === undefined) break
            cursor = page.nextCursor
          }
          if (pages >= FIND_MAX_PAGES && cursor !== undefined) cutShort = true
          return {
            alias: pairing.alias,
            rows,
            ...(access === undefined ? {} : { access }),
            ...(cutShort ? { note: `search stopped after ${String(pages)} pages; more sessions may match` } : {}),
          }
        }
        if (filterRaw !== undefined) {
          try {
            return await runProbe(undefined)
          } catch (error) {
            return { alias: pairing.alias, rows: [errorRow(failureFrom(error, pairing.endpoint).error as ProbeFailure)] }
          }
        }
        const outcome = await probePairingWithinBudget(pairing, deviceProbeOptions, runProbe)
        return outcome.ok ? outcome.value : { alias: pairing.alias, rows: [errorRow(outcome.error)] }
      }))
      const sessions: Record<string, unknown>[] = []
      let access: string | undefined
      const notes: string[] = []
      for (const work of works) {
        if (access === undefined && work.access !== undefined) access = work.access
        if (work.note !== undefined) notes.push(`${work.alias}: ${work.note}`)
        sessions.push(...work.rows)
      }
      sessions.push(...offlineStickRows)
      return {
        ok: true,
        device: deviceLabel,
        ...(access === undefined ? {} : { access }),
        sessions,
        ...(notes.length === 0 ? {} : { note: notes.join('; '), notes }),
      }
    },
  })

  ctx.tools.register({
    name: 'peer_create',
    description: [
      'Create (or adopt) a Session on a paired device as the user would, without prompting it yet. The',
      'host assigns the Workspace from the cwd exactly like a user-created Session, titles it from the first',
      'prompt, and lists it in the target\'s normal sidebar and TUI. Pass cwd/workspaceId, an agent preset,',
      'and optionally a provider/model/chain route. Feed the returned sessionId to peer_ask.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias OR device name that exposes a create block.' },
        alias: { type: 'string', description: 'Alias form of `device` (compatibility).' },
        requestId: { type: 'string', description: 'Idempotency key; a retry with the same payload replays the same Session.' },
        sessionId: { type: 'string', description: 'Adopt this existing Session instead of creating a new one (must already be bound to the alias).' },
        workspaceId: { type: 'string', description: 'Existing Workspace to create the Session in.' },
        cwd: { type: 'string', description: 'Working directory; the host derives the Workspace from it.' },
        preset: { type: 'string', description: 'Agent preset to compose the Session with.' },
        provider: { type: 'string', description: 'Provider route to pin (with model).' },
        model: { type: 'string', description: 'Model id to pin (with provider).' },
        chain: { type: 'string', description: 'Model-group id the Session carries.' },
        reasoningEffort: { type: 'string', description: 'Reasoning effort for the pinned route.' },
        title: { type: 'string', description: 'Title for a freshly created Session (ignored when adopting).' },
        maxTotalTokens: { type: 'number', description: 'Token ceiling for the Session.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          peer: { type: 'string' },
          endpoint: { type: 'string' },
          sessionId: { type: 'string' },
          created: { type: 'boolean' },
          replayed: { type: 'boolean' },
          requestId: { type: 'string' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        if (record.ok !== true) {
          const error = narrow(record.error)
          return [{ type: 'text', text: `peer_create failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}` }]
        }
        return [{
          type: 'text',
          text: `peer_create: ${record.created === true ? 'created' : 'adopted'} ${String(record.sessionId)} on ${String(record.alias)}`
            + `${record.replayed === true ? ' (replayed)' : ''}${typeof record.note === 'string' && record.note !== '' ? ` — ${record.note}` : ''}`,
        }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow(args)
      let alias: string
      try {
        alias = requireAlias(typeof request.device === 'string' && request.device !== '' ? request.device : request.alias)
      } catch (error) {
        return failureFrom(error, '')
      }
      const text = (key: string): string | undefined =>
        typeof request[key] === 'string' && (request[key] as string) !== '' ? request[key] as string : undefined
      const requestId = text('requestId') ?? `peer-bridge-create-${randomUUID()}`
      const sessionId = text('sessionId')
      const workspaceId = text('workspaceId')
      const cwd = text('cwd')
      const preset = text('preset')
      const provider = text('provider')
      const model = text('model')
      const chain = text('chain')
      const reasoningEffort = text('reasoningEffort')
      const title = text('title')
      const maxTotalTokens = typeof request.maxTotalTokens === 'number' && Number.isSafeInteger(request.maxTotalTokens)
        && request.maxTotalTokens > 0 ? request.maxTotalTokens : undefined
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const value = await client.create({
          alias: dialAlias(pairing),
          participant: participantOf(config, document, pairing),
          requestId,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(preset === undefined ? {} : { agentPreset: preset }),
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
          ...(chain === undefined ? {} : { chain }),
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          ...(title === undefined ? {} : { title }),
          ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
        })
        return {
          ok: true,
          alias,
          peer: pairing.peer,
          endpoint: pairing.endpoint,
          sessionId: value.target.sessionId,
          created: value.created,
          replayed: value.replayed === true,
          requestId,
          note: 'prompt it with peer_ask sessionId; its title, workspace, and live state follow user-session rules on the target',
        }
      } catch (error) {
        return { ...failureFrom(error, pairing.endpoint), alias, peer: pairing.peer, endpoint: pairing.endpoint, requestId }
      }
    },
  })

  ctx.tools.register({
    name: 'peer_read',
    annotations: { readOnlyHint: true },
    description: [
      'Read the bounded transcript tail of a peer session plus its normalized status',
      '(idle/running/waiting_for_user/failed), last assistant text, and pending question.',
      'Use it to check what a session created or prompted with peer_create/peer_ask has done.',
      'Address a paired device by alias/device, or THIS host with alias "self" (or "local").',
      'Read-only.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: 'string', description: 'Alias form of `alias` (compatibility).' },
        sessionId: { type: 'string', description: 'Specific Session to read (default: the alias-pinned or peer-created Session).' },
        session: { type: 'string', description: 'Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates.' },
        limit: { type: 'number', description: 'Recent messages to return (1..100, default 20).' },
        maxChars: { type: 'number', description: 'Maximum characters kept per message (64..65536, default 4000).' },
        before: { type: 'number', description: 'History paging: return messages strictly before this event sequence (exclusive; use nextCursor from a prior page).' },
        cursor: { type: 'string', description: 'Alias of `before` (the nextCursor string from a prior page).' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          endpoint: { type: 'string' },
          sessionId: { type: 'string' },
          status: { type: 'string' },
          latch: { type: 'string' },
          lastAssistantText: { type: 'string' },
          pendingQuestion: questionSchema(),
          messages: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                role: { type: 'string' },
                text: { type: 'string' },
                turn: { type: 'number' },
                time: { type: 'number' },
                truncated: { type: 'boolean' },
              },
              required: ['role', 'text'],
            },
          },
          hasMore: { type: 'boolean' },
          nextCursor: { type: 'string' },
          currentStep: { type: 'string' },
          runningTools: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                status: { type: 'string' },
                argumentPreview: { type: 'string' },
              },
              required: ['name'],
            },
          },
          subagents: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string' },
                label: { type: 'string' },
                state: { type: 'string' },
                latestOutput: { type: 'string' },
              },
              required: ['sessionId', 'state'],
            },
          },
          results: { type: 'array', items: { type: 'string' } },
          liveDetails: { type: 'boolean' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderRead(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const targetRaw = typeof request.alias === 'string' && request.alias !== ''
        ? request.alias
        : typeof request.device === 'string' && request.device !== '' ? request.device : undefined
      if (targetRaw === undefined) return badRequest('peer_read needs alias (or device); use "self" for this host')
      const alias = requireAlias(targetRaw)
      const sessionIdArg = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
      const sessionNameArg = nonEmptyTextOf('session', request.session)
      if (sessionNameArg !== undefined && !sessionNameArg.ok) return badRequest(sessionNameArg.message)
      const limit = typeof request.limit === 'number' && Number.isSafeInteger(request.limit) && request.limit > 0 ? request.limit : undefined
      const maxChars = typeof request.maxChars === 'number' && Number.isSafeInteger(request.maxChars) && request.maxChars > 0 ? request.maxChars : undefined
      const beforeRaw = request.before ?? request.cursor
      const before = typeof beforeRaw === 'number' && Number.isSafeInteger(beforeRaw) && beforeRaw > 0
        ? beforeRaw
        : typeof beforeRaw === 'string' && /^\d+$/u.test(beforeRaw) ? Number(beforeRaw) : undefined
      if (beforeRaw !== undefined && before === undefined) return badRequest('before/cursor must be a positive integer sequence')
      let resolved: { readonly pairing: DialablePairing; readonly document: PairingDocument }
      try {
        resolved = resolveEntry(pairingsPath, alias)
      } catch (error) {
        return failureFrom(error, LOCAL_ENDPOINT)
      }
      const { pairing, document } = resolved
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'transcript-tail')
        if (gap !== undefined) return { ...gap, alias, endpoint: endpointDescriptionOf(pairing) }
        let sessionId = sessionIdArg
        if (sessionId === undefined && sessionNameArg?.ok === true) {
          const named = await resolveSessionName(client, pairing, sessionNameArg.value)
          if (!named.ok) return badRequest(named.message)
          sessionId = named.sessionId
        }
        const target = sessionId === undefined ? targetOf(pairing) : { kind: 'session' as const, sessionId }
        const value = narrow(await client.transcript({
          target,
          ...(limit === undefined ? {} : { limit }),
          ...(maxChars === undefined ? {} : { maxChars }),
        }))
        const targetRecord = narrow(value.target)
        const resolvedSessionId = typeof targetRecord.sessionId === 'string' ? targetRecord.sessionId : ''
        let messages: unknown[] = []
        let hasMore = false
        let nextCursor: string | undefined
        try {
          const page = await readMessagePage(client, target, before, limit ?? 20, maxChars ?? 4000)
          messages = page.messages
          hasMore = page.hasMore
          nextCursor = page.nextCursor
          if (messages.length === 0 && before === undefined && Array.isArray(value.messages) && value.messages.length > 0) {
            messages = value.messages
            hasMore = value.hasMore === true
          }
        } catch {
          messages = Array.isArray(value.messages) ? value.messages : []
          hasMore = value.hasMore === true
        }
        let digest: Record<string, unknown> | undefined
        const debugAdvertised = handshake.capabilities.includes('debug-surface')
        if (isLocalPairing(pairing)) {
          digest = await localDigestOf(ctx, resolvedSessionId)
        } else if (debugAdvertised) {
          try {
            digest = narrow(narrow(await client.debugDigest({ target, recentTools: 20 })).digest)
          } catch {
            digest = undefined
          }
        }
        const digestState = narrow(digest?.state)
        const recentToolCalls = Array.isArray(digest?.recentToolCalls) ? digest.recentToolCalls as Record<string, unknown>[] : []
        const runningTools = recentToolCalls.filter(call => call.status === 'running').map(call => ({
          name: String(call.tool ?? ''),
          status: 'running',
          ...(typeof call.argumentPreview === 'string' ? { argumentPreview: call.argumentPreview } : {}),
        }))
        const subagentTree = Array.isArray(digest?.subagentTree) ? digest.subagentTree as Record<string, unknown>[] : []
        const subagents = subagentTree.map((child) => {
          const childId = String(child.childSessionId ?? '')
          const latest = isLocalPairing(pairing) ? localChildLatestOutput(ctx, childId) : undefined
          return {
            sessionId: childId,
            ...(typeof child.preset === 'string' ? { label: child.preset } : {}),
            state: String(child.status ?? 'unknown'),
            ...(latest !== undefined ? { latestOutput: latest } : typeof child.queryPreview === 'string' ? { latestOutput: child.queryPreview } : {}),
          }
        })
        const lastTool = recentToolCalls.at(-1)
        const currentStep = runningTools.length > 0
          ? `running ${runningTools.map(tool => tool.name).join(', ')}`
          : lastTool !== undefined
            ? `last tool ${String(lastTool.tool ?? '')} (${String(lastTool.status ?? 'unknown')})`
            : typeof digestState.latch === 'string' ? `latch ${digestState.latch}` : ''
        const results = (messages as Record<string, unknown>[])
          .filter(message => message.role === 'assistant' && typeof message.text === 'string')
          .map(message => String(message.text))
        return {
          ok: true,
          alias,
          endpoint: endpointDescriptionOf(pairing),
          sessionId: resolvedSessionId,
          status: typeof value.status === 'string' ? value.status : 'idle',
          latch: typeof value.latch === 'string' ? value.latch : 'unknown',
          lastAssistantText: typeof value.lastAssistantText === 'string' ? value.lastAssistantText : '',
          ...(value.pendingQuestion === undefined ? {} : { pendingQuestion: value.pendingQuestion }),
          messages,
          hasMore,
          ...(nextCursor === undefined ? {} : { nextCursor }),
          ...(currentStep === '' ? {} : { currentStep }),
          runningTools,
          subagents,
          results,
          liveDetails: digest !== undefined,
          ...(digest === undefined && !isLocalPairing(pairing)
            ? {
                note: debugAdvertised
                  ? 'status and messages are complete; the live step, running tools and sub-agents are left out because debug access is off for this device (optional: Connections → device → Advanced on that device)'
                  : 'live step, running tools and sub-agents need debug access on this target; returned status and transcript only',
              }
            : {}),
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_peek',
    annotations: { readOnlyHint: true },
    description: [
      'Ask a question ABOUT a chat without touching it: calls the target\'s sideChat.ask (a read-only side',
      'agent with the whole session in reach) and returns its answer plus the point of the chat it is based',
      'on. It never writes to, queues in, or interrupts the target chat. When the target does not offer a',
      'side chat, it falls back to the bounded state and transcript tail from peer_read and says so.',
      'Use peer_peek to understand a running or finished chat; use peer_ask to actually message it.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: 'string', description: 'Alias form of `alias` (compatibility).' },
        sessionId: { type: 'string', description: 'Session to ask about (default: the alias-pinned Session).' },
        session: { type: 'string', description: 'Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates.' },
        question: { type: 'string', description: 'The question about the chat.' },
        threadId: { type: 'string', description: 'Continue an existing side-chat thread.' },
        provider: { type: 'string', description: 'Provider for the side chat (default: the target\'s free model group).' },
        model: { type: 'string', description: 'Model for the side chat.' },
        effort: { type: 'string', description: 'Reasoning effort for the side chat.' },
      },
      required: ['question'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          endpoint: { type: 'string' },
          sessionId: { type: 'string' },
          sideChat: { type: 'boolean' },
          threadId: { type: 'string' },
          answer: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          asOfSeq: { type: 'number' },
          asOf: {},
          running: { type: 'boolean' },
          mainChatStatus: { type: 'string' },
          mainChatRunning: { type: 'boolean' },
          status: { type: 'string' },
          latch: { type: 'string' },
          lastAssistantText: { type: 'string' },
          pendingQuestion: questionSchema(),
          messages: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                role: { type: 'string' },
                text: { type: 'string' },
                turn: { type: 'number' },
                time: { type: 'number' },
                truncated: { type: 'boolean' },
              },
              required: ['role', 'text'],
            },
          },
          hasMore: { type: 'boolean' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        if (record.ok !== true) {
          const error = narrow(record.error)
          return [{ type: 'text', text: `peer_peek failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}${typeof error.hint === 'string' && error.hint !== '' ? ` — ${error.hint}` : ''}` }]
        }
        if (record.sideChat === true) {
          const basis = record.asOfSeq === undefined ? '' : ` (as of seq ${String(record.asOfSeq)}${record.asOf === undefined ? '' : `, ${String(record.asOf)}`})`
          const states = [
            record.running === true ? 'side-chat thread still running' : '',
            record.mainChatRunning === true ? 'main chat is running' : '',
          ].filter(part => part !== '')
          return [{
            type: 'text',
            text: `side chat on ${String(record.alias)} session ${String(record.sessionId)}${record.provider === undefined ? '' : ` via ${String(record.provider)}/${String(record.model ?? '')}`}${basis}:\n${String(record.answer ?? '')}${states.length === 0 ? '' : `\n(${states.join('; ')})`}`,
          }]
        }
        return [{ type: 'text', text: `no side chat available on ${String(record.alias)}; the question was NOT answered. Returned bounded state and transcript tail.\n${renderRead({ ...record, ok: true })}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const targetRaw = typeof request.alias === 'string' && request.alias !== ''
        ? request.alias
        : typeof request.device === 'string' && request.device !== '' ? request.device : undefined
      if (targetRaw === undefined) return badRequest('peer_peek needs alias (or device); use "self" for this host')
      const alias = requireAlias(targetRaw)
      const question = typeof request.question === 'string' ? request.question.trim() : ''
      if (question === '') return badRequest('peer_peek needs a non-empty question')
      const sessionIdArg = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
      const sessionNameArg = nonEmptyTextOf('session', request.session)
      if (sessionNameArg !== undefined && !sessionNameArg.ok) return badRequest(sessionNameArg.message)
      const threadId = nonEmptyTextOf('threadId', request.threadId)
      if (threadId !== undefined && !threadId.ok) return badRequest(threadId.message)
      const provider = nonEmptyTextOf('provider', request.provider)
      if (provider !== undefined && !provider.ok) return badRequest(provider.message)
      const model = nonEmptyTextOf('model', request.model)
      if (model !== undefined && !model.ok) return badRequest(model.message)
      const effort = nonEmptyTextOf('effort', request.effort)
      if (effort !== undefined && !effort.ok) return badRequest(effort.message)
      let resolved: { readonly pairing: DialablePairing; readonly document: PairingDocument }
      try {
        resolved = resolveEntry(pairingsPath, alias)
      } catch (error) {
        return failureFrom(error, LOCAL_ENDPOINT)
      }
      const { pairing, document } = resolved
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        let sessionId = sessionIdArg
        if (sessionId === undefined && sessionNameArg?.ok === true) {
          const named = await resolveSessionName(client, pairing, sessionNameArg.value)
          if (!named.ok) return badRequest(named.message)
          sessionId = named.sessionId
        }
        if (sessionId === undefined) {
          if (pairing.remoteSessionId !== undefined) sessionId = pairing.remoteSessionId
          else {
            const state = narrow(await client.state(targetOf(pairing)))
            const targetRecord = narrow(state.target)
            if (typeof targetRecord.sessionId === 'string') sessionId = targetRecord.sessionId
          }
        }
        if (sessionId === undefined) return badRequest('peer_peek could not resolve a session id on this target')
        const askRequest = {
          sessionId,
          question,
          ...(threadId?.ok === true ? { threadId: threadId.value } : {}),
          ...(provider?.ok === true ? { provider: provider.value } : {}),
          ...(model?.ok === true ? { model: model.value } : {}),
          ...(effort?.ok === true ? { effort: effort.value } : {}),
        }
        try {
          // This host answers from its own side-chat service; a paired device
          // serves the same question through the pairing-checked `peer.peek`.
          const value = narrow(isLocalPairing(pairing)
            ? await client.callNamespace('sideChat', 'ask', askRequest)
            : await peekRemote(client, { ...askRequest, participant: participantOf(config, document, pairing) }))
          let mainChatStatus: string | undefined
          let mainChatRunning: boolean | undefined
          try {
            const stateValue = narrow(await client.state({ kind: 'session' as const, sessionId }))
            const state = narrow(stateValue.state)
            const pendingAsks = Array.isArray(state.pendingAsks) ? state.pendingAsks as PeerPendingAsk[] : []
            const lastTurnEnd = narrow(state.lastTurnEnd)
            mainChatStatus = statusFromLatch(
              typeof state.latch === 'string' ? state.latch : 'idle',
              pendingAsks,
              typeof lastTurnEnd.reason === 'string' ? lastTurnEnd.reason : undefined,
            )
            mainChatRunning = mainChatStatus === 'running'
          } catch {
            // The side-chat answer stands even when the main-chat state read fails.
          }
          return {
            ok: true,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId,
            sideChat: true,
            ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
            answer: typeof value.answer === 'string' ? value.answer : '',
            ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
            ...(typeof value.model === 'string' ? { model: value.model } : {}),
            ...(typeof value.asOfSeq === 'number' ? { asOfSeq: value.asOfSeq } : {}),
            ...(value.asOf === undefined ? {} : { asOf: value.asOf }),
            ...(typeof value.running === 'boolean' ? { running: value.running } : {}),
            ...(mainChatStatus === undefined ? {} : { mainChatStatus }),
            ...(mainChatRunning === undefined ? {} : { mainChatRunning }),
          }
        } catch (error) {
          if (error instanceof PeerBridgeError && error.code.startsWith('side-chat/')) {
            return {
              ok: false,
              alias,
              endpoint: endpointDescriptionOf(pairing),
              sessionId,
              error: { code: error.code, message: error.message, hint: sideChatHint(error.code) },
            }
          }
          const unavailable = error instanceof PeerBridgeError && (
            error.code === 'peer/unavailable'
            || error.code === 'gateway/lookup-not-found'
            || error.code === 'gateway/not-found'
            || error.code === 'peer/capability-missing'
            || error.details.reason === 'namespace-unavailable'
          )
          if (!unavailable) return failureFrom(error, pairing.endpoint)
          const target = { kind: 'session' as const, sessionId }
          const value = narrow(await client.transcript({ target, limit: 20, maxChars: 4000 }))
          const targetRecord = narrow(value.target)
          return {
            ok: true,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId: typeof targetRecord.sessionId === 'string' ? targetRecord.sessionId : sessionId,
            sideChat: false,
            answer: '',
            status: typeof value.status === 'string' ? value.status : 'idle',
            latch: typeof value.latch === 'string' ? value.latch : 'unknown',
            lastAssistantText: typeof value.lastAssistantText === 'string' ? value.lastAssistantText : '',
            ...(value.pendingQuestion === undefined ? {} : { pendingQuestion: value.pendingQuestion }),
            messages: Array.isArray(value.messages) ? value.messages : [],
            hasMore: value.hasMore === true,
            note: 'no side chat was available on this target; the question was NOT answered; returned bounded state and transcript tail',
          }
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_rename',
    description: [
      'Rename a chat (and optionally change its agent preset) on this host, a paired device, or a USB',
      'stick. Works the same for self, peers and sticks; a target that does not support renaming returns',
      'a clear unsupported error. Use peer_find to find the session id first.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: 'string', description: 'Alias form of `alias` (compatibility).' },
        sessionId: { type: 'string', description: 'Session to rename (default: the alias-pinned Session).' },
        session: { type: 'string', description: 'Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates.' },
        title: { type: 'string', description: 'New title for the chat.' },
        preset: { type: 'string', description: 'New agent preset for the chat.' },
        agent: { type: 'string', description: 'Alias of `preset`.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          endpoint: { type: 'string' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          agentPreset: { type: 'string' },
          renamed: { type: 'boolean' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        if (record.ok !== true) {
          const error = narrow(record.error)
          return [{ type: 'text', text: `peer_rename failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}` }]
        }
        return [{
          type: 'text',
          text: `renamed ${String(record.sessionId)} on ${String(record.alias)}${typeof record.title === 'string' && record.title !== '' ? ` to ${JSON.stringify(record.title)}` : ''}${typeof record.agentPreset === 'string' && record.agentPreset !== '' ? ` (agent ${record.agentPreset})` : ''}${typeof record.note === 'string' && record.note !== '' ? ` — ${record.note}` : ''}`,
        }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow(args)
      const targetRaw = typeof request.alias === 'string' && request.alias !== ''
        ? request.alias
        : typeof request.device === 'string' && request.device !== '' ? request.device : undefined
      if (targetRaw === undefined) return badRequest('peer_rename needs alias (or device); use "self" for this host')
      const alias = requireAlias(targetRaw)
      const titleArg = nonEmptyTextOf('title', request.title)
      if (titleArg !== undefined && !titleArg.ok) return badRequest(titleArg.message)
      const presetArg = nonEmptyTextOf('preset', request.preset) ?? nonEmptyTextOf('agent', request.agent)
      if (presetArg !== undefined && !presetArg.ok) return badRequest(presetArg.message)
      const title = titleArg?.ok === true ? titleArg.value : undefined
      const preset = presetArg?.ok === true ? presetArg.value : undefined
      if (title === undefined && preset === undefined) return badRequest('peer_rename needs a title or a preset/agent to change')
      const sessionIdArg = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
      const sessionNameArg = nonEmptyTextOf('session', request.session)
      if (sessionNameArg !== undefined && !sessionNameArg.ok) return badRequest(sessionNameArg.message)
      let resolved: { readonly pairing: DialablePairing; readonly document: PairingDocument }
      try {
        resolved = resolveEntry(pairingsPath, alias)
      } catch (error) {
        return failureFrom(error, LOCAL_ENDPOINT)
      }
      const { pairing, document } = resolved
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        let sessionId = sessionIdArg
        if (sessionId === undefined && sessionNameArg?.ok === true) {
          const named = await resolveSessionName(client, pairing, sessionNameArg.value)
          if (!named.ok) return badRequest(named.message)
          sessionId = named.sessionId
        }
        if (sessionId === undefined) {
          if (pairing.remoteSessionId !== undefined) sessionId = pairing.remoteSessionId
          else {
            const state = narrow(await client.state(targetOf(pairing)))
            const targetRecord = narrow(state.target)
            if (typeof targetRecord.sessionId === 'string') sessionId = targetRecord.sessionId
          }
        }
        if (sessionId === undefined) return badRequest('peer_rename could not resolve a session id on this target')
        if (isLocalPairing(pairing)) {
          const get = (ctx as unknown as { get?: (key: string) => unknown }).get
          if (title !== undefined) {
            const controller = get?.call(ctx, 'sessionController') as { rename?: (request: { sessionId: string; title: string }) => Promise<unknown> } | undefined
            if (typeof controller?.rename !== 'function') {
              return { ok: false, alias, endpoint: endpointDescriptionOf(pairing), sessionId, error: { code: 'peer/capability-missing', message: 'this host cannot rename sessions' } }
            }
            await controller.rename({ sessionId, title })
          }
          if (preset !== undefined) {
            const agents = get?.call(ctx, 'agents') as { get?: (id: string) => unknown } | undefined
            const presets = get?.call(ctx, 'agentPresets') as { select?: (agent: unknown, preset: string) => Promise<unknown> } | undefined
            const agent = agents?.get?.(sessionId)
            if (agent === undefined || typeof presets?.select !== 'function') {
              return { ok: false, alias, endpoint: endpointDescriptionOf(pairing), sessionId, error: { code: 'peer/capability-missing', message: 'this host cannot change a session agent preset' } }
            }
            await presets.select(agent, preset)
          }
          return {
            ok: true,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId,
            ...(title === undefined ? {} : { title }),
            ...(preset === undefined ? {} : { agentPreset: preset }),
            renamed: true,
            note: 'applied on this host',
          }
        }
        if (!handshake.capabilities.includes('session-rename')) {
          return {
            ok: false,
            alias,
            endpoint: endpointDescriptionOf(pairing),
            sessionId,
            error: { code: 'peer/capability-missing', message: 'this target does not support renaming sessions; upgrade the host' },
          }
        }
        const value = narrow(await client.callNamespace('peer', 'rename', {
          target: { kind: 'session', sessionId },
          participant: participantOf(config, document, pairing),
          ...(title === undefined ? {} : { title }),
          ...(preset === undefined ? {} : { agentPreset: preset }),
        }))
        return {
          ok: true,
          alias,
          endpoint: endpointDescriptionOf(pairing),
          sessionId,
          ...(typeof value.title === 'string' ? { title: value.title } : title === undefined ? {} : { title }),
          ...(typeof value.agentPreset === 'string' ? { agentPreset: value.agentPreset } : preset === undefined ? {} : { agentPreset: preset }),
          renamed: true,
          note: 'applied on the target',
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_archive',
    description: [
      'Archive a session on a paired device (or THIS host with alias "self"/"local") in the target',
      'Workspace registry — the same archive set the GUI uses, so the session leaves normal lists.',
      'An active session is refused unless `stopActivity` is true. Works with the existing peer',
      'tools; prefer peer_sessions/peer_find to find the session id first.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias or device name; "self"/"local" targets this host.' },
        device: { type: 'string', description: 'Alias form of `alias` (compatibility).' },
        sessionId: { type: 'string', description: 'Session to archive (default: the alias-pinned or peer-created Session).' },
        stopActivity: { type: 'boolean', description: 'Stop running work first when the Session is active.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          endpoint: { type: 'string' },
          sessionId: { type: 'string' },
          archived: { type: 'boolean' },
          stopped: { type: 'boolean' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        if (record.ok !== true) {
          const error = narrow(record.error)
          return [{ type: 'text', text: `peer_archive failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}` }]
        }
        return [{ type: 'text', text: `archived ${String(record.sessionId)} on ${String(record.alias)}${record.stopped === true ? ' (work stopped)' : ''}` }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const request = narrow(args)
      const targetRaw = typeof request.alias === 'string' && request.alias !== ''
        ? request.alias
        : typeof request.device === 'string' && request.device !== '' ? request.device : undefined
      if (targetRaw === undefined) return badRequest('peer_archive needs alias (or device); use "self" for this host')
      const alias = requireAlias(targetRaw)
      const sessionIdArg = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
      let resolved: { readonly pairing: DialablePairing; readonly document: PairingDocument }
      try {
        resolved = resolveEntry(pairingsPath, alias)
      } catch (error) {
        return failureFrom(error, LOCAL_ENDPOINT)
      }
      const { pairing, document } = resolved
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'session-archive')
        if (gap !== undefined) return { ...gap, alias, endpoint: pairing.endpoint }
        const target = sessionIdArg === undefined ? targetOf(pairing) : { kind: 'session' as const, sessionId: sessionIdArg }
        const value = narrow(await client.archive({
          target,
          participant: participantOf(config, document, pairing),
          ...(request.stopActivity === true ? { stopActivity: true } : {}),
        }))
        const targetRecord = narrow(value.target)
        return {
          ok: true,
          alias,
          endpoint: pairing.endpoint,
          sessionId: typeof targetRecord.sessionId === 'string' ? targetRecord.sessionId : '',
          archived: value.archived === true,
          stopped: value.stopped === true,
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_models',
    description: [
      'List the models and chains a paired peer lets you select for its sessions, with each route\'s',
      'capabilities (tool calling, vision, context window, zero price, gating, whether prompts train on',
      'it, and the reasoning efforts it accepts) and each chain member\'s live state (ready, cooling',
      'down until a time, or retired). Read-only. Use it before choosing a route for peer_ask or',
      'peer_switch_model. The peer enforces its own allow list, so the result already excludes what you',
      'may not use; when the peer cannot offer model choice at all, the result says to upgrade the host.',
      'The alias names the pairing (the member device in the fleet convention) and is the same string',
      'on both devices — it is NOT the target host name.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias of the peer session.' },
        limit: { type: 'number', description: 'Maximum rows in this page; the peer clamps it.' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous page\'s nextCursor.' },
        zeroPrice: { type: 'boolean', description: 'Only routes the peer can prove are free of charge.' },
        tools: { type: 'boolean', description: 'Only routes the peer can prove support tool calling.' },
      },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          chains: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                dynamic: { type: 'boolean' },
                members: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      provider: { type: 'string' },
                      model: { type: 'string' },
                      state: { type: 'string', enum: ['ready', 'cooldown', 'deprecated'] },
                      cooldownUntil: { type: 'number' },
                    },
                    required: ['provider', 'model', 'state'],
                  },
                },
              },
              required: ['id', 'dynamic', 'members'],
            },
          },
          models: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                provider: { type: 'string' },
                model: { type: 'string' },
                tools: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
                vision: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
                contextWindow: { type: 'number' },
                zeroPrice: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
                gated: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
                trainsOnData: { type: 'string', enum: ['yes', 'no', 'unknown'] },
                reasoningEfforts: { type: 'array', items: { type: 'string' } },
              },
              required: ['provider', 'model', 'tools', 'vision', 'zeroPrice', 'gated', 'trainsOnData', 'reasoningEfforts'],
            },
          },
          nextCursor: { type: 'string' },
          selectable: {
            type: 'object',
            additionalProperties: false,
            properties: {
              chains: { type: 'array', items: { type: 'string' } },
              models: { type: 'array', items: { type: 'string' } },
              reasoningEfforts: { type: 'array', items: { type: 'string' } },
              requireZeroPrice: { type: 'boolean' },
              requireNoTraining: { type: 'boolean' },
              requireTools: { type: 'boolean' },
              allowSwitch: { type: 'string', enum: ['never', 'idle-only'] },
            },
            required: ['chains', 'models', 'requireZeroPrice', 'requireNoTraining', 'requireTools', 'allowSwitch'],
          },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderModels(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const filter = modelsFilterOf(request)
      if (filter !== undefined && !filter.ok) return badRequest(filter.message)
      const limit = positiveIntegerOf('limit', request.limit)
      if (limit !== undefined && !limit.ok) return badRequest(limit.message)
      const cursor = nonEmptyTextOf('cursor', request.cursor)
      if (cursor !== undefined && !cursor.ok) return badRequest(cursor.message)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'model-discovery')
        if (gap !== undefined) return gap
        const value = await client.models({
          alias: dialAlias(pairing),
          participant: participantOf(config, document, pairing),
          ...(filter === undefined ? {} : { filter: filter.value }),
          ...(cursor === undefined ? {} : { cursor: cursor.value }),
          ...(limit === undefined ? {} : { limit: limit.value }),
        })
        return {
          ok: true,
          alias,
          chains: value.chains,
          models: value.models,
          ...(value.nextCursor === undefined ? {} : { nextCursor: value.nextCursor }),
          selectable: value.selectableByThisAlias,
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_switch_model',
    description: [
      'Move a paired peer session to another model or chain for its next turn. The session must be',
      'idle; a running or waiting session refuses the switch. Name provider and model, or a chain id',
      '(a chain alone runs its first ready member), optionally with a reasoning effort. The peer',
      'enforces its own allow list, so a refusal names the reason and the refused route; read',
      'peer_models first to see what is selectable. Mutating: this changes the remote session, not',
      'this one. The result reports the applied route, the previous one when known, and whether this',
      'call was an already-applied retry.',
      'The alias names the pairing (the member device in the fleet convention) and is the same string',
      'on both devices — it is NOT the target host name.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias of the peer session.' },
        sessionId: { type: 'string', description: 'Existing Session to switch (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find.' },
        provider: { type: 'string', description: 'Provider id of the route to run (with model).' },
        model: { type: 'string', description: 'Model id of the route to run (with provider).' },
        chain: { type: 'string', description: 'Chain id to run instead of, or narrowing, an explicit route.' },
        reasoningEffort: { type: 'string', description: 'Adapter-supported reasoning effort for the chosen route.' },
        requestId: {
          type: 'string',
          description: 'Optional retry key: reuse the value from a failed attempt to replay it instead of switching twice.',
        },
      },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          requestId: { type: 'string' },
          selection: {
            type: 'object',
            additionalProperties: false,
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              chain: { type: 'string' },
              reasoningEffort: { type: 'string' },
            },
            required: ['provider', 'model'],
          },
          previous: {
            type: 'object',
            additionalProperties: false,
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              chain: { type: 'string' },
              reasoningEffort: { type: 'string' },
            },
            required: ['provider', 'model'],
          },
          replayed: { type: 'boolean' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderSwitch(value) }],
    },
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const session = nonEmptyTextOf('sessionId', request.sessionId)
      if (session !== undefined && !session.ok) return badRequest(session.message)
      const route = switchRouteOf(request)
      if (!route.ok) return badRequest(route.message)
      const requestId = nonEmptyTextOf('requestId', request.requestId)
      if (requestId !== undefined && !requestId.ok) return badRequest(requestId.message)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      const id = requestId === undefined ? `peer-bridge-${randomUUID()}` : requestId.value
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'model-switch')
        if (gap !== undefined) return gap
        const value = await client.selectModel({
          target: sessionTargetOf(pairing, session?.value),
          participant: participantOf(config, document, pairing),
          requestId: id,
          provider: route.value.provider ?? '',
          model: route.value.model ?? '',
          ...(route.value.chain === undefined ? {} : { chain: route.value.chain }),
          ...(route.value.reasoningEffort === undefined ? {} : { reasoningEffort: route.value.reasoningEffort }),
        })
        return {
          ok: true,
          alias,
          requestId: id,
          selection: value.selected,
          ...(value.previous === undefined ? {} : { previous: value.previous }),
          replayed: value.replayed === true,
          note: value.replayed === true
            ? 'this switch was already applied; the result is the original one'
            : 'the remote session will run the selected route on its next turn',
        }
      } catch (error) {
        const failure = failureFrom(error, pairing.endpoint)
        return { ...failure, alias, requestId: id }
      }
    },
  })

  ctx.tools.register({
    name: 'peer_settings_get',
    description: [
      'Read the deployment settings this pairing allows: the default model/chain, persona/seat routes,',
      'provider enablement, and picker model visibility. Requires the host to advertise settings-control',
      'and the pair to be user-owned at debug exposure (or explicitly opted in). Read-only.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: { alias: { type: 'string', description: 'Pairing alias of the target device.' } },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          settings: { type: 'object' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        if (record.ok !== true) return [{ type: 'text', text: `peer_settings_get failed [${String(narrow(record.error).code ?? 'unknown')}]: ${String(narrow(record.error).message ?? '')}` }]
        const settings = narrow(record.settings)
        const model = narrow(settings.defaultModel)
        const providers = Array.isArray(settings.providers) ? settings.providers : []
        const enabled = providers.filter(provider => narrow(provider).enabled === true).map(provider => String(narrow(provider).provider))
        return [{ type: 'text', text: `settings on ${String(record.alias)}: default ${modelLabel({ provider: String(model.provider ?? ''), model: String(model.model ?? ''), ...(typeof model.chain === 'string' ? { chain: model.chain } : {}) }) || 'not set'}; providers enabled: ${enabled.length === 0 ? 'none' : enabled.join(', ')}` }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'settings-control')
        if (gap !== undefined) return gap
        const settings = await client.settingsGet({ target: targetOf(pairing), participant: participantOf(config, document, pairing) })
        return { ok: true, alias, settings }
      } catch (error) {
        return await stickSettingsFailure(error, pairing, pairing.endpoint, client)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_settings_set',
    description: [
      'Change deployment settings on a paired device through the same settings.mutate path its Settings UI',
      'uses, so the target UI updates live and connections sync sees a normal user edit. Closed change kinds:',
      'default-model (provider/model[/chain|reasoningEffort]), persona-route (persona + provider/model, or clear),',
      'provider-enabled (provider, enabled), model-visibility (provider, model, hidden). Requires settings-control.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias of the target device.' },
        requestId: { type: 'string', description: 'Optional retry key for a lost reply.' },
        userConfirmed: { type: 'boolean', description: 'Set true after the owner explicitly said yes to this exact action, for example when a change widens access (enabling a provider or unhiding a model). Recorded in the audit entry; not sent to older hosts.' },
        changes: {
          type: 'array',
          description: 'One or more closed-set settings changes, applied in order.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', enum: ['default-model', 'persona-route', 'provider-enabled', 'model-visibility'] },
              provider: { type: 'string' },
              model: { type: 'string' },
              chain: { type: 'string' },
              reasoningEffort: { type: 'string' },
              persona: { type: 'string' },
              clear: { type: 'boolean' },
              enabled: { type: 'boolean' },
              hidden: { type: 'boolean' },
            },
            required: ['kind'],
          },
        },
      },
      required: ['alias', 'changes'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          settings: { type: 'object' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        return [{
          type: 'text',
          text: record.ok === true
            ? `settings applied on ${String(record.alias)}`
            : `peer_settings_set failed [${String(narrow(record.error).code ?? 'unknown')}]: ${String(narrow(record.error).message ?? '')}`,
        }]
      },
    },
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const changes = request.changes
      if (!Array.isArray(changes) || changes.length === 0) return badRequest('peer_settings_set needs a non-empty changes array')
      const requestId = nonEmptyTextOf('requestId', request.requestId)
      if (requestId !== undefined && !requestId.ok) return badRequest(requestId.message)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'settings-control')
        if (gap !== undefined) return gap
        const value = await client.settingsSet({
          target: targetOf(pairing),
          participant: participantOf(config, document, pairing),
          ...(requestId?.ok === true ? { requestId: requestId.value } : {}),
          changes: changes as never,
        })
        return { ok: true, alias, settings: value.view }
      } catch (error) {
        return await stickSettingsFailure(error, pairing, pairing.endpoint, client)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_providers',
    description: 'List the providers a paired device reports (enablement and whether the route is currently usable). Compact view; requires settings-control.',
    parameters: {
      type: 'object',
      properties: { alias: { type: 'string', description: 'Pairing alias of the target device.' } },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' }, alias: { type: 'string' }, providers: { type: 'array', items: { type: 'object' } }, error: failureSchema() },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        if (record.ok !== true) return [{ type: 'text', text: `peer_providers failed [${String(narrow(record.error).code ?? 'unknown')}]: ${String(narrow(record.error).message ?? '')}` }]
        const providers = Array.isArray(record.providers) ? record.providers.map(provider => narrow(provider)) : []
        return [{ type: 'text', text: providers.length === 0 ? `no providers reported on ${String(record.alias)}` : providers.map(provider => `• ${String(provider.provider)} ${provider.enabled === true ? 'enabled' : 'disabled'}${provider.usable === true ? '' : ' (unusable)'}`).join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        const gap = capabilityGap(handshake.capabilities, 'settings-control')
        if (gap !== undefined) return gap
        const settings = await client.settingsGet({ target: targetOf(pairing), participant: participantOf(config, document, pairing) })
        return { ok: true, alias, providers: settings.providers }
      } catch (error) {
        return await stickSettingsFailure(error, pairing, pairing.endpoint, client)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_ask',
    description: [
      'Send a message to a paired peer session as an attributed peer turn, then follow the remote',
      'session until the turn reaches a terminal state and return the remote answer (or the structured',
      'failure when the turn failed). If the followed turn enters waiting_approval, the call returns',
      'EARLY with status "waiting_approval" and the pending ask(s) (askId, kind, toolName, reason)',
      'instead of blocking: decide each with peer_asks/peer_answer, then call peer_ask again with',
      'resume set to the returned requestId to follow the same turn to completion. A host that goes',
      'silent mid-follow (for example a sleeping laptop) is detected by a reachability probe after',
      'the configured probeIntervalMs and returns status "host_unreachable" without cancelling the',
      'remote turn. Remote asks that',
      'appear while following are surfaced locally for the operator to answer. The remote runs with',
      'its OWN tools, workspace, and approvals.',
      'The alias names the pairing (the member device in the fleet convention) and is the same string',
      'on both devices — it is NOT the target host name.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias or device name of the peer session to prompt.' },
        message: { type: 'string', description: 'The message to send (plain text); omit when resuming.' },
        sessionId: {
          type: 'string',
          description: [
            'Attach and prompt an EXISTING session discovered with peer_sessions instead of the alias-pinned',
            'pinned/created session. The host enforces its sessionAccess policy and records attribution.',
          ].join(' '),
        },
        session: { type: 'string', description: 'Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates.' },
        mode: {
          type: 'string',
          enum: ['queue', 'steer', 'replace'],
          description: 'queue (default) adds a turn; steer injects into the running step; replace stops the active turn and its descendant cascade, waits bounded for that turn to end (never dropping queued messages), then sends the message. A route change also needs true idle and is refused before cancelling when queued messages would run next. If the turn does not end in time, the new message is NOT sent.',
        },
        preset: { type: 'string', description: 'When this call creates a session: the agent preset to compose it with.' },
        agent: { type: 'string', description: 'Alias of `preset`, for callers that name an agent role.' },
        waitMs: { type: 'number', description: `How long to follow, in milliseconds (default ${String(waitMs)}).` },
        resume: {
          type: 'string',
          description: [
            'A requestId from a prior peer_ask result (waiting_approval or pending): continues',
            'following that same remote turn to its terminal state without sending the message again.',
          ].join(' '),
        },
        requestId: { type: 'string', description: 'Retry key from a lost reply. Retry with the same message and create options; use resume to follow without resending.' },
        provider: { type: 'string', description: 'When this call creates the session: provider of the route it starts on (with model).' },
        model: { type: 'string', description: 'When this call creates the session: model it starts on (with provider).' },
        chain: { type: 'string', description: 'When this call creates the session: chain id it starts on (its first ready member runs).' },
        reasoningEffort: { type: 'string', description: 'When this call creates the session: reasoning effort for the chosen route or chain.' },
        cwd: { type: 'string', description: 'When this call creates the session: working directory (within the pairing create limit).' },
        maxTotalTokens: { type: 'number', description: 'When this call creates the session: token ceiling; the peer stops the session when it is reached.' },
        limits: {
          type: 'object',
          description: 'Worker-parity limits; on an ordinary host only limits.maxTotalTokens (the token ceiling) is enforceable.',
          properties: { maxTotalTokens: { type: 'number' } },
        },
      },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          pending: { type: 'boolean' },
          alias: { type: 'string' },
          sessionId: { type: 'string' },
          created: { type: 'boolean' },
          requestId: { type: 'string' },
          createRequestId: { type: 'string' },
          disposition: { type: 'string' },
          terminalState: { type: 'string' },
          instanceId: { type: 'string' },
          replayed: { type: 'boolean' },
          admitted: { type: 'boolean' },
          resumed: { type: 'boolean' },
          status: { type: 'string' },
          settled: { type: 'boolean' },
          superseded: { type: 'boolean' },
          turn: { type: 'number' },
          terminal: { type: 'string' },
          error: failureSchema(),
          remoteError: {
            type: 'object',
            additionalProperties: false,
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
            },
            required: ['code', 'message'],
          },
          answer: { type: 'string' },
          asks: { type: 'array', items: { type: 'string' } },
          pendingAsks: { type: 'array', items: askItemSchema() },
          latch: { type: 'string' },
          cursor: { type: 'number' },
          queuedBefore: { type: 'number' },
          prepend: { type: 'boolean' },
          replaceNote: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderAsk(value) }],
    },
    async execute(args, exec) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const message = typeof request.message === 'string' ? request.message : ''
      const resumeRaw = request.resume
      if (resumeRaw !== undefined && (typeof resumeRaw !== 'string' || resumeRaw === '')) {
        return { ok: false, error: { code: 'gateway/bad-request', message: 'resume must be the requestId string from a prior peer_ask result' } }
      }
      const resume = typeof resumeRaw === 'string' ? resumeRaw : undefined
      const requestId = nonEmptyTextOf('requestId', request.requestId)
      if (requestId !== undefined && !requestId.ok) return badRequest(requestId.message)
      if (resume !== undefined && requestId !== undefined) return badRequest('peer_ask takes either resume or requestId, not both')
      if (resume !== undefined && message.trim() !== '') {
        return { ok: false, error: { code: 'gateway/bad-request', message: 'resume continues a followed turn; drop message (the first peer_ask already sent it)' } }
      }
      if (resume === undefined && message.trim() === '') return { ok: false, error: { code: 'gateway/bad-request', message: 'peer_ask needs a non-empty message' } }
      if (message.length > MAX_MESSAGE_CHARS) {
        return { ok: false, error: { code: 'gateway/bad-request', message: `peer_ask message exceeds ${String(MAX_MESSAGE_CHARS)} characters` } }
      }
      const limits = createLimitsOf(request.limits)
      if (limits !== undefined && !limits.ok) return badRequest(limits.message)
      const createRouting = askCreateRoutingOf({
        ...request,
        maxTotalTokens: request.maxTotalTokens ?? (limits?.ok === true ? limits.value.maxTotalTokens : undefined),
      })
      if (!createRouting.ok) return badRequest(createRouting.message)
      const cwdArg = nonEmptyTextOf('cwd', request.cwd)
      if (cwdArg !== undefined && !cwdArg.ok) return badRequest(cwdArg.message)
      const sessionIdArg = nonEmptyTextOf('sessionId', request.sessionId)
      if (sessionIdArg !== undefined && !sessionIdArg.ok) return badRequest(sessionIdArg.message)
      const sessionNameArg = nonEmptyTextOf('session', request.session)
      if (sessionNameArg !== undefined && !sessionNameArg.ok) return badRequest(sessionNameArg.message)
      const modeRaw = request.mode
      if (modeRaw !== undefined && modeRaw !== 'queue' && modeRaw !== 'steer' && modeRaw !== 'replace') {
        return badRequest('mode must be one of "queue", "steer", "replace"')
      }
      const mode = modeRaw === 'steer' || modeRaw === 'replace' ? modeRaw : 'queue'
      if (resume !== undefined && mode !== 'queue') return badRequest('resume continues a followed turn; mode applies only to a new prompt')
      const presetArg = nonEmptyTextOf('preset', request.preset) ?? nonEmptyTextOf('agent', request.agent)
      if (presetArg !== undefined && !presetArg.ok) return badRequest(presetArg.message)
      const sessionId = sessionIdArg?.ok === true ? sessionIdArg.value : undefined
      const sessionName = sessionNameArg?.ok === true ? sessionNameArg.value : undefined
      const createPreset = presetArg?.ok === true ? presetArg.value : undefined
      const routeKeys = ['provider', 'model', 'chain', 'reasoningEffort'] as const
      const hasRoute = routeKeys.some(key => createRouting.value[key] !== undefined)
      const existingRoute = sessionId !== undefined || sessionName !== undefined
        ? {
            ...(createRouting.value.provider === undefined ? {} : { provider: createRouting.value.provider }),
            ...(createRouting.value.model === undefined ? {} : { model: createRouting.value.model }),
            ...(createRouting.value.chain === undefined ? {} : { chain: createRouting.value.chain }),
            ...(createRouting.value.reasoningEffort === undefined ? {} : { reasoningEffort: createRouting.value.reasoningEffort }),
          }
        : undefined
      if ((sessionId !== undefined || sessionName !== undefined) && (cwdArg?.ok === true || createPreset !== undefined || createRouting.value.maxTotalTokens !== undefined)) {
        return badRequest('sessionId/session prompts an existing session; cwd/preset/maxTotalTokens options apply only when creating a new one')
      }
      const createRoutingForRun = sessionId !== undefined || sessionName !== undefined
        ? (hasRoute ? {} : createRouting.value)
        : createRouting.value
      const requestedWait = typeof request.waitMs === 'number' && Number.isFinite(request.waitMs) && request.waitMs > 0
        ? Math.trunc(request.waitMs)
        : waitMs
      const engagementRequestId = requestId?.value ?? `peer-ask-${randomUUID()}`
      let engagement: EngagementRecord | undefined
      const onEngagement = (event: RunEngagementEvent): void => {
        if (event.type === 'open') {
          if (engagement !== undefined && engagementOpen(engagement) && engagement.sessionId === event.sessionId) return
          engagement = openEngagement(engagements, {
            ...(exec.agent?.session === undefined ? {} : { callerSessionId: exec.agent.session.id }),
            alias,
            sessionId: event.sessionId,
            requestId: engagementRequestId,
          }, 'ask')
          persistEngagements()
          return
        }
        if (event.type === 'notice') {
          if (engagement !== undefined && appendEngagementNotice(engagement, event.notice)) {
            deliver(exec.agent, interimNoticeText(alias, engagement.sessionId, event.notice))
            persistEngagements()
          }
          return
        }
        if (engagement !== undefined && closeEngagement(engagement, event.settlement)) {
          // The synchronous tool result is this ask's settlement; closing the
          // window here is what stops later target activity from notifying us.
          persistEngagements()
        }
      }
      return runAsk(ctx, {
        pairingsPath,
        noticesPath,
        waitMs: requestedWait,
        settleMs,
        probeIntervalMs,
        remoteApprovals,
        config,
        signal: AbortSignal.any([exec.signal, closed.signal]),
        cardSignal: closed.signal,
        askCards,
        agent: exec.agent,
        alias,
        message,
        ...(resume === undefined ? {} : { resume }),
        ...(requestId === undefined ? {} : { requestId: requestId.value }),
        ...(exec.agent?.session === undefined ? {} : { toolCallKey: JSON.stringify([exec.agent.session.id, exec.callId]) }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(sessionName === undefined ? {} : { sessionName }),
        mode,
        ...(existingRoute === undefined || Object.keys(existingRoute).length === 0 ? {} : { existingRoute }),
        ...(createPreset === undefined ? {} : { createPreset }),
        ...(cwdArg?.ok === true ? { createCwd: cwdArg.value } : {}),
        ...(exec.agent === undefined ? {} : { hopCount: outboundHopCountOf(exec.agent) }),
        createRouting: createRoutingForRun,
        allowCreate: true,
        onEngagement,
        onSessionChanged: emitSessionChanged,
        deps: effectiveDeps,
      })
    },
  })

  ctx.tools.register({
    name: 'peer_asks',
    annotations: { readOnlyHint: true },
    description: 'List retained asks on a paired peer session, including expired asks. Only pending approvals and questions can take a new decision with peer_answer.',
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias of the peer session.' },
        sessionId: { type: 'string', description: 'Session whose asks are listed (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find.' },
      },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          sessionId: { type: 'string' },
          latch: { type: 'string' },
          instanceId: { type: 'string' },
          asks: {
            type: 'array',
            items: askItemSchema(),
          },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderAsks(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const session = nonEmptyTextOf('sessionId', request.sessionId)
      if (session !== undefined && !session.ok) return badRequest(session.message)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const handshake = await client.handshake()
        if (handshake.capabilities.includes('durable-asks')) {
          const value = await client.asks({ alias: dialAlias(pairing), sessionId: session?.value ?? pairing.remoteSessionId })
          const sessionId = session?.value ?? pairing.remoteSessionId ?? value.asks[0]?.sessionId
          // A tool result must be plain JSON, so an absent field is left out instead of being undefined.
          return {
            ok: true,
            alias,
            instanceId: value.instanceId,
            ...(sessionId === undefined ? {} : { sessionId }),
            asks: value.asks.map(ask => ({
              ...askPayload(ask),
              state: ask.state,
              ...(ask.settlementReason === undefined ? {} : { settlementReason: ask.settlementReason }),
              ...(ask.answeredBy === undefined ? {} : { answeredBy: answeredByPayload(ask.answeredBy) }),
            })),
          }
        }
        warnAskCapabilities(handshake, effectiveDeps, ['durable-asks'])
        const value = await client.state(sessionTargetOf(pairing, session?.value))
        return {
          ok: true,
          alias,
          sessionId: value.target.sessionId,
          latch: value.state.latch,
          asks: value.state.pendingAsks.map(ask => ({ ...askPayload(ask), state: 'pending' })),
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  ctx.tools.register({
    name: 'peer_answer',
    description: [
      'Answer one pending ask on a paired peer session. Approvals take outcome allowed-once or rejected;',
      'questions take answers[] naming each question id and the selected option labels (see peer_asks for',
      'the ids and options). Reuse requestId and the same decision after a lost reply; an expired ask',
      'cannot take a new decision. An ask marked needsUser is refused until you ask your user and pass',
      'userConfirmed: true with their decision. A malformed selection is rejected here with the',
      'reason and never reaches the host.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias of the peer session (or device for an exec ask).' },
        device: { type: 'string', description: 'Alias form of `alias` for an exec ask returned by peer_exec/peer_fs_write.' },
        sessionId: { type: 'string', description: 'Session that raised the ask (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find.' },
        askId: { type: 'string', description: 'Remote ask id from peer_asks, peer_ask, or a peer_exec/peer_fs_write waiting_approval result.' },
        requestId: { type: 'string', description: 'Retry ID from an earlier answer; reuse only with the same decision.' },
        outcome: { type: 'string', enum: ['allowed-once', 'rejected'], description: 'Approval outcome (allowed-always is not grantable from a peer).' },
        answers: {
          type: 'array',
          description: 'Question-ask answer: one entry per remote question id with the selected option labels.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'Question id from peer_asks.' },
              selected: { type: 'array', items: { type: 'string' }, description: 'Selected option labels.' },
              custom: { type: 'string', description: 'Optional free-text answer.' },
            },
            required: ['id', 'selected'],
          },
        },
        userConfirmed: { type: 'boolean', description: 'Set only after the user explicitly decided this exact ask. Required for an ask marked needsUser and to allow a peer_exec or peer_fs_write ask; never set it on your own judgement.' },
      },
      required: ['askId'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          askId: { type: 'string' },
          requestId: { type: 'string' },
          replayed: { type: 'boolean' },
          payloadHash: { type: 'string' },
          instanceId: { type: 'string' },
          settled: { type: 'boolean' },
          alreadyAnswered: { type: 'boolean' },
          confirmation: { type: 'string' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => [{ type: 'text', text: renderAnswer(value) }],
    },
    async execute(args) {
      const request = narrow(args)
      const aliasRaw = typeof request.alias === 'string' && request.alias !== ''
        ? request.alias
        : typeof request.device === 'string' && request.device !== '' ? request.device : undefined
      if (aliasRaw === undefined) return badRequest('peer_answer needs an alias (or device)')
      const alias = aliasRaw
      const session = nonEmptyTextOf('sessionId', request.sessionId)
      if (session !== undefined && !session.ok) return badRequest(session.message)
      const askId = typeof request.askId === 'string' && request.askId !== '' ? request.askId : undefined
      if (askId === undefined) return { ok: false, error: { code: 'gateway/bad-request', message: 'peer_answer needs an askId' } }
      if (!remoteApprovals) {
        return {
          ok: false,
          error: {
            code: 'peer/forbidden',
            message: 'remote peer answers are disabled in worker mode without an end-to-end job/fence binding',
          },
        }
      }
      const retry = nonEmptyTextOf('requestId', request.requestId)
      if (retry !== undefined && !retry.ok) return badRequest(retry.message)
      const outcome = request.outcome
      const rawAnswers = Array.isArray(request.answers) ? request.answers : undefined
      if (outcome !== undefined && rawAnswers !== undefined) {
        return badRequest('peer_answer takes either outcome (approval) or answers (question), not both')
      }
      if (outcome === undefined && rawAnswers === undefined) {
        return badRequest('peer_answer needs outcome for an approval ask or answers[] for a question ask')
      }
      if (outcome !== undefined && outcome !== 'allowed-once' && outcome !== 'rejected') {
        return badRequest('peer_answer outcome must be allowed-once or rejected (allowed-always is not grantable from a peer)')
      }
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      const participant = participantOf(config, document, pairing)
      if (outcome === 'allowed-once' || outcome === 'rejected') {
        const execAnswer = await tryExecAnswer(client, alias, askId, outcome, userConfirmedOf(request), askCards)
        if (execAnswer !== undefined) return execAnswer
      }
      let target = sessionTargetOf(pairing, session?.value)
      let answer: Parameters<PeerClient['answer']>[0]['answer']
      let durableAsks = false
      let confirmation: { readonly userConfirmed?: true } = {}
      try {
        const handshake = await client.handshake()
        warnAskCapabilities(handshake, effectiveDeps, ['ask-idempotent-answer'])
        // Older hosts reject unknown fields and never mark an ask needsUser.
        if (userConfirmedOf(request) && handshake.capabilities.includes('session-approvals')) confirmation = { userConfirmed: true }
        durableAsks = handshake.capabilities.includes('durable-asks')
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
      if (outcome !== undefined) {
        answer = { kind: 'approval', outcome }
      } else {
        const parsed = parseQuestionSelections(rawAnswers ?? [])
        if (!parsed.ok) return badRequest(parsed.message)
        let pending: PeerPendingAsk | undefined
        try {
          if (durableAsks) {
            const value = await client.asks({ alias: dialAlias(pairing), sessionId: session?.value ?? pairing.remoteSessionId })
            const retained = value.asks.find(candidate => candidate.askId === askId)
            pending = retained
            if (retained !== undefined) target = { kind: 'session', sessionId: retained.sessionId }
          } else {
            const value = await client.state(target)
            pending = value.state.pendingAsks.find(candidate => candidate.askId === askId)
          }
        } catch (error) {
          return failureFrom(error, pairing.endpoint)
        }
        if (pending === undefined) {
          return badRequest(`no pending ask ${askId} on ${alias} — it may have settled or the session changed; re-run peer_asks`)
        }
        if (pending.kind !== 'question') {
          return badRequest(`ask ${askId} is an approval ask; answer it with outcome allowed-once or rejected`)
        }
        const normalized = normalizeQuestionSelections(pending.questions ?? [], parsed.selections)
        if (!normalized.ok) return badRequest(normalized.message)
        answer = { kind: 'question', answer: normalized.answer }
      }
      let requestId: string
      try {
        requestId = retry?.value ?? recordAnswerId(dirname(noticesPath), pairing, participant, askId)
      } catch {
        return { ok: false, settled: false, error: { code: 'peer/unavailable', message: 'Could not record the local answer retry ID; no answer was sent.' } }
      }
      try {
        const value = await client.answer({
          target,
          participant,
          askId,
          requestId,
          answer,
          ...confirmation,
        })
        askCards.abort(askId, new Error('answered by calling agent'))
        return {
          ok: value.accepted === true && value.settled === true,
          alias,
          askId,
          requestId,
          settled: value.settled === true,
          replayed: value.replayed,
          payloadHash: value.payloadHash,
          instanceId: value.instanceId,
          confirmation: 'confirmed',
          note: value.replayed === true ? 'The host replayed the recorded answer; no new decision was delivered.' : answer.kind === 'question'
            ? 'question settled; the first answer won'
            : 'ask settled; the first answer won',
        }
      } catch (error) {
        const conflict = error instanceof PeerBridgeError && error.code === 'peer/conflict'
        if (conflict) askCards.abort(askId, new Error('ask settled elsewhere'))
        if (error instanceof PeerBridgeError && (error.code === 'peer/target-unreachable' || error.code === 'peer/result-unknown' || error.details.reason === 'missing-result-envelope')) {
          const reread = await client.state(target).catch(() => undefined)
          const gone = reread !== undefined && !reread.state.pendingAsks.some(candidate => candidate.askId === askId)
          const message = gone
            ? 'The answer reply was lost and the ask is no longer pending. This does not establish who answered or whether it expired; reuse the same request ID and decision to check for replay.'
            : 'The answer reply was lost; reuse the same request ID and decision to check for replay.'
          return { ok: false, alias, askId, requestId, settled: false, confirmation: 'lost', note: message, error: { code: 'peer/target-unreachable', message } }
        }
        const refusal = answerRefusal(error)
        const failure = failureFrom(error, pairing.endpoint)
        return {
          ok: false,
          alias,
          askId,
          requestId,
          settled: false,
          note: refusal ?? (conflict
            ? 'another participant already answered this ask (peer/conflict) — report it; do not retry blind'
            : failure.error.message),
          error: refusal === undefined ? failure.error : { ...failure.error, message: refusal },
        }
      }
    },
  })

  ctx.tools.register({
    name: 'peer_dispatch',
    description: [
      'Start a background task on a paired device and return immediately with a handle. Creates a NEW',
      'remote session (optionally with a chosen agent preset, model, and cwd), prompts it with `task`,',
      'and keeps following out of band. When the remote turn settles, the result (final assistant text,',
      'terminal status, errors, and any ask summary) is delivered back into THIS session as a notification',
      'message, and peer_result(handle) fetches it on demand. Use peer_sessions to find an existing',
      'session and peer_ask to prompt it synchronously instead. The alias names the pairing or the device.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', description: 'Pairing alias OR device name to dispatch to.' },
        alias: { type: 'string', description: 'Alias form of `device` (kept for compatibility).' },
        task: { type: 'string', description: 'The prompt to send to the remote session.' },
        sessionId: { type: 'string', description: 'Dispatch to this existing session instead of creating a new one.' },
        session: { type: 'string', description: 'Session title/name to resolve instead of sessionId; an ambiguous name returns the candidates.' },
        mode: {
          type: 'string',
          enum: ['queue', 'steer', 'replace'],
          description: 'queue (default) adds a turn; steer injects into the running step; replace stops the active turn and its descendant cascade, waits bounded for that turn to end (never dropping queued messages), then sends the task. A route change also needs true idle and is refused before cancelling when queued messages would run next. If the turn does not end in time, the task is NOT sent.',
        },
        preset: { type: 'string', description: 'Agent preset to compose the remote session with.' },
        agent: { type: 'string', description: 'Alias of `preset`.' },
        cwd: { type: 'string', description: 'Working directory for the new remote session (within the pairing create limit).' },
        provider: { type: 'string', description: 'Provider of the route the new session starts on (with model).' },
        model: { type: 'string', description: 'Model the new session starts on (with provider).' },
        chain: { type: 'string', description: 'Chain id the new session starts on.' },
        reasoningEffort: { type: 'string', description: 'Reasoning effort for the chosen route/chain.' },
        maxTotalTokens: { type: 'number', description: 'Token ceiling for the new session; the peer stops it when reached.' },
        limits: {
          type: 'object',
          description: 'Worker-parity limits; on an ordinary host only limits.maxTotalTokens is enforceable.',
          properties: { maxTotalTokens: { type: 'number' } },
        },
        waitMs: { type: 'number', description: 'Overall background wall-clock bound before the handle is reported failed.' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          handle: { type: 'string' },
          alias: { type: 'string' },
          peer: { type: 'string' },
          endpoint: { type: 'string' },
          sessionId: { type: 'string' },
          status: { type: 'string' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        return [{
          type: 'text',
          text: record.ok === true
            ? `dispatched ${String(record.handle)} → ${String(record.peer)} session ${String(record.sessionId)} · the result arrives here when the turn settles (peer_result("${String(record.handle)}"))`
            : `peer_dispatch failed [${String(narrow(record.error).code ?? 'unknown')}]: ${String(narrow(record.error).message ?? '')}`,
        }]
      },
    },
    async execute(args, exec) {
      const request = narrow(args)
      const target = typeof request.device === 'string' && request.device !== ''
        ? request.device
        : typeof request.alias === 'string' && request.alias !== '' ? request.alias : undefined
      if (target === undefined) return badRequest('peer_dispatch needs device (alias or device name)')
      const task = typeof request.task === 'string' ? request.task : ''
      if (task.trim() === '') return badRequest('peer_dispatch needs a non-empty task')
      if (task.length > MAX_MESSAGE_CHARS) return badRequest(`task exceeds ${String(MAX_MESSAGE_CHARS)} characters`)
      const limits = createLimitsOf(request.limits)
      if (limits !== undefined && !limits.ok) return badRequest(limits.message)
      const routing = askCreateRoutingOf({
        ...request,
        maxTotalTokens: request.maxTotalTokens ?? (limits?.ok === true ? limits.value.maxTotalTokens : undefined),
      })
      if (!routing.ok) return badRequest(routing.message)
      const presetArg = nonEmptyTextOf('preset', request.preset) ?? nonEmptyTextOf('agent', request.agent)
      if (presetArg !== undefined && !presetArg.ok) return badRequest(presetArg.message)
      const cwdArg = nonEmptyTextOf('cwd', request.cwd)
      if (cwdArg !== undefined && !cwdArg.ok) return badRequest(cwdArg.message)
      const sessionIdArg = nonEmptyTextOf('sessionId', request.sessionId)
      if (sessionIdArg !== undefined && !sessionIdArg.ok) return badRequest(sessionIdArg.message)
      const sessionNameArg = nonEmptyTextOf('session', request.session)
      if (sessionNameArg !== undefined && !sessionNameArg.ok) return badRequest(sessionNameArg.message)
      const modeRaw = request.mode
      if (modeRaw !== undefined && modeRaw !== 'queue' && modeRaw !== 'steer' && modeRaw !== 'replace') {
        return badRequest('mode must be one of "queue", "steer", "replace"')
      }
      const mode = modeRaw === 'steer' || modeRaw === 'replace' ? modeRaw : 'queue'
      const preset = presetArg?.ok === true ? presetArg.value : undefined
      const cwd = cwdArg?.ok === true ? cwdArg.value : undefined
      const existingSessionId = sessionIdArg?.ok === true ? sessionIdArg.value : undefined
      const existingSessionName = sessionNameArg?.ok === true ? sessionNameArg.value : undefined
      if ((existingSessionId !== undefined || existingSessionName !== undefined) && (cwd !== undefined || preset !== undefined || routing.value.maxTotalTokens !== undefined)) {
        return badRequest('sessionId/session dispatches to an existing session; cwd/preset/maxTotalTokens apply only when creating a new one')
      }
      let resolved: { readonly pairing: DialablePairing; readonly document: PairingDocument }
      try {
        resolved = resolveEntry(pairingsPath, target)
      } catch (error) {
        return badRequest(errorText(error))
      }
      const { pairing, document } = resolved
      const participant = participantOf(config, document, pairing)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      const handle = `dispatch-${randomUUID()}`
      const createRequestId = `peer-dispatch-create-${randomUUID()}`
      let sessionId: string
      let existingRoute: { readonly provider?: string; readonly model?: string; readonly chain?: string; readonly reasoningEffort?: string } | undefined
      try {
        const handshake = await client.handshake()
        if (existingSessionId !== undefined || existingSessionName !== undefined) {
          let targetSessionId = existingSessionId
          if (targetSessionId === undefined && existingSessionName !== undefined) {
            const named = await resolveSessionName(client, pairing, existingSessionName)
            if (!named.ok) return badRequest(named.message)
            targetSessionId = named.sessionId
          }
          if (targetSessionId === undefined) return badRequest('peer_dispatch could not resolve the existing session')
          // Check the session exists and is accessible before recording a dispatch handle.
          try {
            await client.state({ kind: 'session', sessionId: targetSessionId })
          } catch (error) {
            const failure = failureFrom(error, pairing.endpoint)
            const code = failure.error.code
            const label = code === 'peer/target-unreachable' || code === 'device_offline' || code === 'peer/result-unknown'
              ? 'could not be reached'
              : code === 'peer/not-found' || code === 'peer/not-paired'
                ? 'was not found'
                : code === 'peer/forbidden' || code === 'gateway/forbidden' || code === 'gateway/unauthorized'
                  ? 'was refused'
                  : 'is not accessible'
            return {
              ...failure,
              alias: pairing.alias,
              endpoint: endpointDescriptionOf(pairing),
              sessionId: targetSessionId,
              error: {
                ...failure.error,
                message: `the existing chat ${targetSessionId} on ${pairing.alias} ${label}: ${failure.error.message}`,
              },
            }
          }
          sessionId = targetSessionId
          const routeKeys = ['provider', 'model', 'chain', 'reasoningEffort'] as const
          if (routeKeys.some(key => routing.value[key] !== undefined)) {
            existingRoute = {
              ...(routing.value.provider === undefined ? {} : { provider: routing.value.provider }),
              ...(routing.value.model === undefined ? {} : { model: routing.value.model }),
              ...(routing.value.chain === undefined ? {} : { chain: routing.value.chain }),
              ...(routing.value.reasoningEffort === undefined ? {} : { reasoningEffort: routing.value.reasoningEffort }),
            }
          }
        } else {
          warnAskCapabilities(handshake, effectiveDeps, ['session-create', 'session-attach', 'create-receipts'])
          const value = await client.create({
            alias: dialAlias(pairing),
            participant,
            requestId: createRequestId,
            ...(cwd === undefined ? {} : { cwd }),
            ...(preset === undefined ? {} : { agentPreset: preset }),
            ...routing.value,
          })
          sessionId = value.target.sessionId
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
      const dispatchRequestId = `peer-dispatch-run-${randomUUID()}`
      const record: DispatchRecord = {
        handle,
        caller: exec.agent,
        ...(exec.agent?.session === undefined ? {} : { callerSessionId: exec.agent.session.id }),
        alias: pairing.alias,
        ...(isStickPairing(pairing) ? { stickId: pairing.peer } : {}),
        sessionId,
        requestId: dispatchRequestId,
        createdAt: Date.now(),
        status: 'running',
        notified: false,
      }
      rememberDispatch(record)
      const overallMs = typeof request.waitMs === 'number' && Number.isFinite(request.waitMs) && request.waitMs > 0
        ? Math.trunc(request.waitMs)
        : waitMs
      const hopCount = exec.agent === undefined ? 0 : outboundHopCountOf(exec.agent)
      void watchDispatch(record, overallMs, {
        message: task,
        mode,
        ...(existingRoute === undefined ? {} : { existingRoute }),
        ...(hopCount === 0 ? {} : { hopCount }),
      })
      return {
        ok: true,
        handle,
        alias: pairing.alias,
        peer: pairing.peer,
        sessionId,
        status: 'running',
        note: 'background dispatch started; its result is delivered into this session when the remote turn settles',
      }
    },
  })

  ctx.tools.register({
    name: 'peer_result',
    annotations: { readOnlyHint: true },
    description: 'Fetch the recorded outcome of a peer_dispatch handle (status, final answer, structured errors). Use after the settlement notification, or to poll a running dispatch.',
    parameters: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'The handle returned by peer_dispatch.' },
      },
      required: ['handle'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          handle: { type: 'string' },
          alias: { type: 'string' },
          sessionId: { type: 'string' },
          status: { type: 'string' },
          createdAt: { type: 'string' },
          settledAt: { type: 'string' },
          settlement: { type: 'string' },
          answer: { type: 'string' },
          terminalState: { type: 'string' },
          result: {},
          error: failureSchema(),
          note: { type: 'string' },
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        const failure = dispatchFailure(record.settlement, record.result)
        return [{
          type: 'text',
          text: record.ok === true
            ? `peer_result ${String(record.handle)} [${String(record.status)}]${typeof record.answer === 'string' && record.answer !== '' ? ` — ${record.answer}` : ''}${failure === undefined ? '' : ` — ${failure}`}${typeof record.note === 'string' && record.note !== '' ? ` (${record.note})` : ''}`
            : `peer_result failed: ${String(narrow(record.error).message ?? '')}`,
        }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const request = narrow(args)
      const handle = typeof request.handle === 'string' && request.handle !== '' ? request.handle : undefined
      if (handle === undefined) return badRequest('peer_result needs a handle')
      const record = dispatches.get(handle)
      if (record === undefined) {
        return { ok: false, error: { code: 'peer/not-found', message: `no dispatch handle ${JSON.stringify(handle)} on this host` } }
      }
      const online = record.stickId === undefined || stickTargetLink(pairingsPath, record.stickId).state === 'online'
      if (record.status === 'unknown' && online) {
        // The PC is back: follow the same request again. A quick outcome is
        // returned here; a later one arrives as a notice.
        record.status = 'running'
        record.error = undefined
        record.settlement = undefined
        record.settledAt = undefined
        await Promise.race([watchDispatch(record, waitMs), delay(RESULT_REFRESH_MS, closed.signal)])
        if ((record.status as DispatchRecord['status']) === 'running') record.notified = false
        persistDispatches()
      }
      const shaped = record.result === undefined ? {} : narrow(record.result)
      const answer = typeof shaped.answer === 'string' ? shaped.answer : ''
      return {
        ok: true,
        handle,
        alias: record.alias,
        ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
        status: record.status,
        createdAt: new Date(record.createdAt).toISOString(),
        ...(record.settledAt === undefined ? {} : { settledAt: new Date(record.settledAt).toISOString() }),
        ...(record.settlement === undefined ? {} : { settlement: record.settlement }),
        ...(answer === '' ? {} : { answer }),
        ...(typeof shaped.terminalState === 'string' ? { terminalState: shaped.terminalState } : {}),
        ...(record.result === undefined ? {} : { result: record.result }),
        ...(record.error === undefined ? {} : { error: record.error }),
        note: record.status === 'running'
          ? online
            ? 'remote turn still running; the result is also delivered as a notification when it settles'
            : 'the PC is not connected, so the outcome is not known yet; the result is delivered as a notification once the PC is back'
          : '',
      }
    },
  })

  ctx.tools.register({
    name: 'peer_cancel',
    description: 'Cancel the active turn on a paired peer session, attributed to this caller. A human on the remote preempts peers; this asks the remote to stop.',
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: 'Pairing alias of the peer session.' },
        sessionId: { type: 'string', description: 'Session whose active turn is stopped (default: the alias-bound Session). Required on self when no Session is bound; find it with peer_find.' },
      },
      required: ['alias'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          alias: { type: 'string' },
          cancelled: { type: 'boolean' },
          stopIntent: stopIntentSchema(),
          confirmation: { type: 'string' },
          note: { type: 'string' },
          error: failureSchema(),
        },
        required: ['ok'],
      },
      render: (_args, value) => {
        const record = narrow(value)
        return [{
          type: 'text',
          text: record.ok === true
            ? `${record.cancelled === true ? 'Stop requested on' : 'No active turn reported on'} ${String(record.alias)} — ${String(record.note ?? '')}${record.stopIntent === undefined ? '' : `\n${stopIntentText(record.stopIntent)}`}`
            : `peer_cancel failed: ${String(narrow(record.error).message ?? '')}`,
        }]
      },
    },
    async execute(args) {
      const request = narrow(args)
      const alias = requireAlias(request.alias)
      const session = nonEmptyTextOf('sessionId', request.sessionId)
      if (session !== undefined && !session.ok) return badRequest(session.message)
      const { pairing, document } = resolveEntry(pairingsPath, alias)
      const client = makeClient(pairing, config, document.device, effectiveDeps)
      try {
        const value = await client.cancel({ target: sessionTargetOf(pairing, session?.value), participant: participantOf(config, document, pairing) })
        if (value.stopIntent === undefined) effectiveDeps.onCompatibilityWarning?.('peer cancel did not report stop-intent')
        return {
          ok: true,
          alias,
          cancelled: value.cancelled,
          ...(value.stopIntent === undefined ? {} : { stopIntent: value.stopIntent }),
          confirmation: 'confirmed',
          note: value.cancelled ? 'remote Stop was requested; this does not prove teardown' : 'remote session had no active turn',
        }
      } catch (error) {
        if (error instanceof PeerBridgeError && (error.code === 'peer/target-unreachable' || error.code === 'peer/result-unknown')) {
          // The cancel may have preempted the turn before the confirmation was
          // lost; a fresh latch read distinguishes that from "never reached".
          const reread = await client.state(sessionTargetOf(pairing, session?.value)).catch(() => undefined)
          if (reread !== undefined && reread.state.latch !== 'running') {
            return {
              ok: true,
              alias,
              cancelled: false,
              confirmation: 'lost',
              ...(reread.state.stopIntent === undefined ? {} : { stopIntent: reread.state.stopIntent }),
              note: 'the cancel confirmation was lost (transport failure); the remote reports no active turn — it may have completed or been cancelled',
            }
          }
        }
        return failureFrom(error, pairing.endpoint)
      }
    },
  })

  // Resume the durable outbox from a previous process. Settled-but-unnotified
  // rows redeliver their notice; running rows reopen the follow (no prompt is
  // resent because the stored request id makes the turn admission idempotent).
  for (const record of dispatches.values()) {
    record.caller ??= liveCaller(record)
    if (record.status === 'running') void watchDispatch(record, waitMs)
    else if (!record.notified) deliverDispatchNotice(record, persistDispatches)
  }
}

/** Whether a stick result only says that the link was lost, not how the turn ended. */
function isLinkLoss(result: unknown, deadline: number, linkChanged: boolean): boolean {
  const shaped = narrow(result)
  if (shaped.terminal !== undefined || shaped.status === 'waiting_approval') return false
  if (linkChanged) return true
  const kind = classifyPeerSettlement(result).kind
  // A follow that ends without a terminal well before its deadline was cut off.
  if (kind === 'target-unreachable' || (kind === 'timeout' && Date.now() < deadline - 100)) return true
  const { code } = narrow(shaped.error)
  return code === 'device_offline' || code === 'peer/result-unknown' || code === 'peer/forbidden'
}

/** One background remote dispatch the bridge tracks until its turn settles. */
interface DispatchRecord {
  readonly handle: string
  /** Live caller, resolved from `callerSessionId` on load; never persisted. */
  caller: Agent | undefined
  readonly callerSessionId?: string
  readonly alias: string
  /** Device id when the target is a USB stick, whose link can drop and return. */
  readonly stickId?: string
  readonly createdAt: number
  sessionId?: string
  /** Prompt request id, deterministic so a resume is idempotent after restart. */
  readonly requestId?: string
  /** `unknown`: a stick's link was lost for good before an outcome arrived. */
  status: 'running' | 'settled' | 'failed' | 'unknown'
  settledAt?: number
  result?: unknown
  error?: { readonly code: string; readonly message: string; readonly endpoint?: string }
  /** Closed settlement kind recorded by the engagement window. */
  settlement?: string
  notified: boolean
}

/** On-disk dispatch shape (no live Agent; result is bounded). */
interface StoredDispatch {
  readonly handle: string
  readonly callerSessionId?: string
  readonly alias: string
  readonly stickId?: string
  readonly createdAt: number
  readonly sessionId?: string
  readonly requestId?: string
  readonly status: DispatchRecord['status']
  readonly settledAt?: number
  readonly result?: unknown
  readonly error?: { readonly code: string; readonly message: string; readonly endpoint?: string }
  readonly settlement?: string
  readonly notified: boolean
}

/** Default durable dispatch-outbox path under the same home as the notices. */
function defaultDispatchPath(noticesDir: string): string {
  return join(noticesDir, 'peer-bridge', 'dispatches.json')
}

/** Load the bounded outbox; a malformed file is ignored rather than fatal. */
function loadDispatches(path: string): Map<string, DispatchRecord> {
  const out = new Map<string, DispatchRecord>()
  try {
    if (!existsSync(path)) return out
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { readonly version?: unknown; readonly records?: unknown }
    if (raw.version !== 1 || !Array.isArray(raw.records)) return out
    for (const value of raw.records) {
      if (value === null || typeof value !== 'object') continue
      const row = value as Record<string, unknown>
      if (typeof row.handle !== 'string' || typeof row.alias !== 'string' || typeof row.createdAt !== 'number') continue
      const status = row.status === 'settled' || row.status === 'failed' || row.status === 'unknown' ? row.status : 'running'
      out.set(row.handle, {
        handle: row.handle,
        caller: undefined,
        ...(typeof row.callerSessionId === 'string' ? { callerSessionId: row.callerSessionId } : {}),
        alias: row.alias,
        ...(typeof row.stickId === 'string' ? { stickId: row.stickId } : {}),
        createdAt: row.createdAt,
        ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {}),
        ...(typeof row.requestId === 'string' ? { requestId: row.requestId } : {}),
        status,
        ...(typeof row.settledAt === 'number' ? { settledAt: row.settledAt } : {}),
        ...(row.result === undefined ? {} : { result: row.result }),
        ...(row.error !== undefined && typeof row.error === 'object' ? { error: row.error as StoredDispatch['error'] } : {}),
        ...(typeof row.settlement === 'string' ? { settlement: row.settlement } : {}),
        notified: row.notified === true,
      })
    }
  } catch {
    // A corrupt outbox only loses historical results; peer_result reports not-found.
  }
  return out
}

/** Persist the bounded outbox atomically enough for a best-effort handle store. */
function saveDispatches(path: string, records: ReadonlyMap<string, DispatchRecord>): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const rows: StoredDispatch[] = []
    for (const record of records.values()) {
      rows.push({
        handle: record.handle,
        ...(record.callerSessionId === undefined ? {} : { callerSessionId: record.callerSessionId }),
        alias: record.alias,
        ...(record.stickId === undefined ? {} : { stickId: record.stickId }),
        createdAt: record.createdAt,
        ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
        ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
        status: record.status,
        ...(record.settledAt === undefined ? {} : { settledAt: record.settledAt }),
        ...(record.result === undefined ? {} : { result: record.result }),
        ...(record.error === undefined ? {} : { error: record.error }),
        ...(record.settlement === undefined ? {} : { settlement: record.settlement }),
        notified: record.notified,
      })
    }
    let body = JSON.stringify({ version: 1, records: rows })
    // Bound the file: drop settled result bodies first, then the oldest rows.
    if (body.length > 1_500_000) {
      for (const row of rows) {
        if (row.status !== 'running') (row as { result?: unknown; status: StoredDispatch['status'] }).result = undefined
      }
      body = JSON.stringify({ version: 1, records: rows })
    }
    writeFileSync(path, body, { mode: 0o600 })
  } catch {
    // Best-effort persistence; the live map still serves this process.
  }
}

interface AskRunOptions {
  readonly pairingsPath: string
  readonly noticesPath: string
  readonly waitMs: number
  /** Quiet window after a terminal before the session is accepted as settled. */
  readonly settleMs: number
  /** Idle interval before a silent host is probed for reachability; 0 disables. */
  readonly probeIntervalMs: number
  readonly remoteApprovals: boolean
  readonly config: ResolvedConfig
  readonly signal: AbortSignal
  /** Lifetime of local cards/watchers after the tool returns; defaults to `signal`. */
  readonly cardSignal?: AbortSignal
  /** Shared local-card registry so peer_answer can withdraw a card immediately. */
  readonly askCards: LocalAskCards
  readonly agent?: Agent
  readonly alias: string
  readonly message: string
  /** RequestId of a prior result to resume; no prompt is sent when set. */
  readonly resume?: string
  readonly requestId?: string
  /** True when the caller follows on after this result, so it is not announced as an outcome. */
  readonly isInterim?: (result: unknown) => boolean
  readonly toolCallKey?: string
  /** Create-time routing and ceiling; only ever applied when this call creates the session. */
  readonly createRouting: {
    readonly provider?: string
    readonly model?: string
    readonly chain?: string
    readonly reasoningEffort?: string
    readonly maxTotalTokens?: number
  }
  readonly allowCreate: boolean
  /** Existing Session to attach and prompt instead of the alias's pinned/created one. */
  readonly sessionId?: string
  /** Session title/name to resolve instead of sessionId. */
  readonly sessionName?: string
  /** Delivery choice: queue (default), steer the running turn, or stop and replace. */
  readonly mode?: 'queue' | 'steer' | 'replace'
  /** Route to apply to an existing Session before prompting it. */
  readonly existingRoute?: {
    readonly provider?: string
    readonly model?: string
    readonly chain?: string
    readonly reasoningEffort?: string
  }
  /** Agent preset override for a created Session (caller-selected). */
  readonly createPreset?: string
  /** Working directory for a created Session (caller-selected). */
  readonly createCwd?: string
  /** Hop count to send; defaults to the caller's inbound peer hop + 1. */
  readonly hopCount?: number
  /** Receives engagement lifecycle events for this followed turn. */
  readonly onEngagement?: (event: RunEngagementEvent) => void
  /** Receives the completion/wait/failure notification for the hub event stream. */
  readonly onSessionChanged?: (change: PeerSessionChange) => void
  readonly deps: BridgeDeps
}

/** Engagement lifecycle emitted by one followed run. */
type RunEngagementEvent =
  | { readonly type: 'open'; readonly sessionId: string }
  | { readonly type: 'notice'; readonly notice: PeerEngagementNotice }
  | { readonly type: 'settle'; readonly settlement: PeerSettlement; readonly sessionId?: string }

function warnAskCapabilities(host: PeerHandshakeValue, deps: BridgeDeps, capabilities: readonly string[]): void {
  for (const capability of capabilities) {
    if (!host.capabilities.includes(capability)) deps.onCompatibilityWarning?.(`peer host does not advertise ${capability}`)
  }
}

function lostInputReply(client: PeerClient, kind: PeerInputReceiptKind, alias: string, requestId: string, createRequestId: string, error: unknown): Promise<unknown> | undefined {
  if (!(error instanceof PeerBridgeError)) return undefined
  const reason = error.details.reason
  if (error.code !== 'peer/target-unreachable' && error.code !== 'peer/result-unknown' && reason !== 'missing-result-envelope'
    && !(error.code === 'peer/unavailable' && reason === 'receipt-finalize-failed')) return undefined
  return (async () => {
    const receipt = await client.receipt({ alias, requestId: kind === 'create' ? createRequestId : requestId, kind }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS)).catch(() => undefined)
    const dispositions = kind === 'create' ? ['created', 'adopted'] : ['queued', 'claimed', 'cancelled_before_dispatch', 'terminal']
    const disposition = receipt?.found === true && dispositions.includes(receipt.disposition) ? receipt.disposition : 'unknown'
    return {
      ok: false, alias, requestId, ...(kind === 'create' ? { createRequestId } : {}), disposition,
      ...(receipt?.sessionId === undefined ? {} : { sessionId: receipt.sessionId }),
      ...(receipt?.instanceId === undefined ? {} : { instanceId: receipt.instanceId }),
      ...(receipt?.terminalState === undefined ? {} : { terminalState: receipt.terminalState }),
      error: { code: error.code, message: `Peer ${kind} reply could not be confirmed; receipt disposition: ${disposition}.` },
    }
  })()
}

async function runAsk(ctx: Context, options: AskRunOptions): Promise<unknown> {
  const result = await runAskInner(ctx, options)
  const settlement = classifyPeerSettlement(result)
  const shaped = narrow(result)
  const sessionId = typeof shaped.sessionId === 'string' ? shaped.sessionId : undefined
  if (options.isInterim?.(result) === true) return result
  if (settlement.kind !== 'waiting-approval') {
    options.onEngagement?.({ type: 'settle', settlement, ...(sessionId === undefined ? {} : { sessionId }) })
  }
  const answer = typeof shaped.answer === 'string' && shaped.answer !== '' ? shaped.answer.slice(0, 1000) : undefined
  const errorRecord = shaped.error === undefined ? undefined : narrow(shaped.error)
  const error = errorRecord !== undefined && typeof errorRecord.code === 'string'
    ? { code: errorRecord.code, message: String(errorRecord.message ?? '') }
    : undefined
  options.onSessionChanged?.({
    alias: options.alias,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(options.resume === undefined && options.requestId !== undefined ? { requestId: options.requestId } : {}),
    status: sessionChangedStatus(settlement.kind),
    settlement: settlement.kind,
    ...(answer === undefined ? {} : { answer }),
    ...(error === undefined ? {} : { error }),
    at: new Date().toISOString(),
  })
  return result
}

async function runAskInner(ctx: Context, options: AskRunOptions): Promise<unknown> {
  const { pairing, document } = resolveEntry(options.pairingsPath, options.alias)
  const client = makeClient(pairing, options.config, document.device, options.deps)
  const participant = participantOf(options.config, document, pairing)
  // Resume continues a turn whose prompt was already admitted: no new message,
  // no create, and the original requestId keeps record attribution exact (the
  // resumed follow may replay the admission and even the turn's terminal in
  // its opening snapshot).
  const resumed = options.resume !== undefined && options.resume !== ''
  const requestId = options.resume ?? options.requestId ?? (options.toolCallKey === undefined
    ? `peer-bridge-${randomUUID()}`
    : `peer-bridge-${createHash('sha256').update(options.toolCallKey).digest('hex')}`)
  const createRequestId = `peer-bridge-create-${createHash('sha256').update(requestId).digest('hex')}`
  let created = false
  let createAttempted = false
  let handshake: PeerHandshakeValue
  try {
    handshake = await client.handshake()
    warnAskCapabilities(handshake, options.deps, ['bounded-follow', 'ask-idempotent-answer'])
  } catch (error) {
    return failureFrom(error, pairing.endpoint)
  }
  let resolvedSessionId = options.sessionId
  if (resolvedSessionId === undefined && options.sessionName !== undefined && !resumed) {
    const named = await resolveSessionName(client, pairing, options.sessionName)
    if (!named.ok) return badRequest(named.message)
    resolvedSessionId = named.sessionId
  }
  let requestedTarget = resolvedSessionId === undefined
    ? targetOf(pairing)
    : ({ kind: 'session', sessionId: resolvedSessionId } as const)
  if (resolvedSessionId !== undefined && !resumed) {
    warnAskCapabilities(handshake, options.deps, ['session-attach'])
    try {
      await client.attach({ alias: dialAlias(pairing), participant, sessionId: resolvedSessionId })
    } catch (error) {
      return failureFrom(error, pairing.endpoint)
    }
  }
  const hopCount = options.hopCount
  let baseline: Awaited<ReturnType<PeerClient['state']>>
  const createOrReplay = async () => {
    createAttempted = true
    const defaults = pairing.create ?? {}
    const routeOverride = options.createRouting.provider !== undefined || options.createRouting.chain !== undefined
    const routing = { ...(routeOverride ? {} : pairing.createRouting ?? {}), ...options.createRouting }
    warnAskCapabilities(handshake, options.deps, [
      'session-create', 'create-receipts',
      ...(routing.provider !== undefined || routing.chain !== undefined ? ['model-routing-at-create'] : []),
      ...(routing.maxTotalTokens === undefined ? [] : ['token-ceiling']),
    ])
    const preset = options.createPreset ?? (typeof defaults.agentPreset === 'string' ? defaults.agentPreset : undefined)
    const value = await client.create({
      alias: dialAlias(pairing), participant, requestId: createRequestId,
      ...(options.createCwd !== undefined ? { cwd: options.createCwd } : typeof defaults.cwd === 'string' ? { cwd: defaults.cwd } : {}),
      ...(preset === undefined ? {} : { agentPreset: preset }),
      ...routing,
    })
    created = value.created
    // Use the session this receipt names, not a potentially rebound alias.
    requestedTarget = { kind: 'session', sessionId: value.target.sessionId }
    return client.state(requestedTarget)
  }
  try {
    baseline = await client.state(requestedTarget)
  } catch (error) {
    const code = error instanceof PeerBridgeError ? error.code : ''
    if (resumed || !options.allowCreate || requestedTarget.kind !== 'alias' || (code !== 'peer/not-paired' && code !== 'peer/not-found')) {
      return failureFrom(error, pairing.endpoint)
    }
    try {
      baseline = await createOrReplay()
    } catch (createError) {
      return lostInputReply(client, 'create', dialAlias(pairing), requestId, createRequestId, createError)
        ?? { ...failureFrom(createError, pairing.endpoint), requestId, createRequestId }
    }
  }
  if (!resumed && !createAttempted && requestedTarget.kind === 'alias' && handshake.capabilities.includes('input-disposition')
    && (options.requestId !== undefined || Object.keys(options.createRouting).length > 0)) {
    try {
      const prior = await client.receipt({ alias: dialAlias(pairing), requestId: createRequestId, kind: 'create' }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS))
      if (prior.found) baseline = await createOrReplay()
    } catch (error) {
      return (createAttempted ? lostInputReply(client, 'create', dialAlias(pairing), requestId, createRequestId, error) : undefined)
        ?? { ...failureFrom(error, pairing.endpoint), requestId, createRequestId }
    }
  }
  if (options.onEngagement !== undefined) {
    options.onEngagement({ type: 'open', sessionId: baseline.target.sessionId })
  }
  const mode = options.mode ?? 'queue'
  const route = options.existingRoute
  const hasRoute = route !== undefined && Object.keys(route).length > 0
  if (!resumed && mode === 'steer' && !handshake.capabilities.includes('prompt-steer')) {
    return { ok: false, alias: pairing.alias, sessionId: baseline.target.sessionId, error: { code: 'peer/capability-missing', message: 'this target does not support steering a running turn; upgrade the host' } }
  }
  if (!resumed && hasRoute) {
    const routeError = existingRouteError(route)
    if (routeError !== undefined) return badRequest(routeError)
    if (!handshake.capabilities.includes('model-switch')) {
      return { ok: false, alias: pairing.alias, sessionId: baseline.target.sessionId, error: { code: 'peer/capability-missing', message: 'this target does not support switching models; upgrade the host' } }
    }
  }
  // A retry with the same requestId must not cancel the task it already
  // started. Check the durable prompt receipt before any replace side effect.
  let replaying = false
  if (!resumed && (mode === 'replace' || hasRoute) && options.requestId !== undefined && handshake.capabilities.includes('input-disposition')) {
    try {
      const prior = await client.receipt({ alias: dialAlias(pairing), requestId, kind: 'prompt' }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS))
      replaying = prior.found
    } catch (error) {
      return { ...failureFrom(error, pairing.endpoint), requestId }
    }
  }
  const baselineState = narrow(baseline.state)
  const queuedBefore = typeof baselineState.queuedMessages === 'number' && Number.isSafeInteger(baselineState.queuedMessages) && baselineState.queuedMessages >= 0
    ? baselineState.queuedMessages
    : undefined
  const canPrepend = handshake.capabilities.includes('prompt-prepend')
  const baselineLast = narrow(baselineState.lastTurnEnd)
  const replaceBaselineTurn = typeof baselineLast.turn === 'number' ? Number(baselineLast.turn) : undefined
  const baselineSince = typeof baselineState.since === 'number' ? baselineState.since : undefined
  const baselineLastAt = typeof baselineLast.at === 'number' ? baselineLast.at : undefined
  // A lead turn is open for `running`, and for `waiting_subagents` only when
  // the open turn started after the last turn ended. `waiting_approval` can
  // outlive its turn (a parked ask), so it does not imply an open lead turn.
  const leadTurnOpen = typeof baselineState.turnOpen === 'boolean'
    ? baselineState.turnOpen
    : baseline.state.latch === 'running'
      || (baseline.state.latch === 'waiting_subagents'
        && (baselineLastAt === undefined || baselineSince === undefined || baselineLastAt < baselineSince))
  let replaceNote: string | undefined
  let prependUsed = false
  if (!resumed && mode === 'replace' && !replaying) {
    const activeTurn = leadTurnOpen
    const activeDescendants = baseline.state.activeDescendants > 0
    const active = baseline.state.latch !== 'idle' || activeDescendants
    if (active && hasRoute) {
      if (queuedBefore === undefined) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          error: {
            code: 'peer/conflict',
            message: 'a route change needs an idle session, but this host does not report queued messages; the old task was NOT stopped and the new message was NOT sent',
          },
        }
      }
      if (queuedBefore > 0) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          error: {
            code: 'peer/conflict',
            message: `a route change needs an idle session, but ${String(queuedBefore)} queued message(s) would run next; the old task was NOT stopped and the new message was NOT sent`,
          },
        }
      }
    }
    if (active) {
      try {
        // Never drop queued prompts: other agents and the owner may own them.
        await client.cancel({ target: requestedTarget, participant, dropQueued: false })
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
      const waitMs = Math.min(options.waitMs, REPLACE_IDLE_TIMEOUT_MS)
      try {
        if (activeTurn) {
          const ended = await waitForTurnEnd(client, requestedTarget, replaceBaselineTurn, waitMs, options.signal)
          if (!ended) {
            if (options.signal.aborted) {
              return {
                ok: false,
                alias: pairing.alias,
                sessionId: baseline.target.sessionId,
                requestId,
                admitted: false,
                error: { code: 'peer/aborted', message: 'the old task was stopped and the new message was NOT sent (cancelled)' },
              }
            }
            return {
              ok: false,
              pending: true,
              alias: pairing.alias,
              sessionId: baseline.target.sessionId,
              requestId,
              admitted: false,
              error: {
                code: 'peer/conflict',
                message: 'the old task was asked to stop but its turn did not end in time; the new message was NOT sent',
              },
              note: 'the old task was asked to stop; the new message was NOT sent. Retry with the same requestId after the turn ends.',
            }
          }
        }
        if (activeDescendants) {
          const stopped = await waitForDescendantsStopped(client, requestedTarget, waitMs, options.signal)
          if (!stopped) {
            if (options.signal.aborted) {
              return {
                ok: false,
                alias: pairing.alias,
                sessionId: baseline.target.sessionId,
                requestId,
                admitted: false,
                error: { code: 'peer/aborted', message: 'the old task was stopped and the new message was NOT sent (cancelled)' },
              }
            }
            return {
              ok: false,
              pending: true,
              alias: pairing.alias,
              sessionId: baseline.target.sessionId,
              requestId,
              admitted: false,
              error: {
                code: 'peer/conflict',
                message: 'the old task was asked to stop but its sub-agents did not stop in time; the new message was NOT sent',
              },
            }
          }
        }
      } catch (error) {
        return failureFrom(error, pairing.endpoint)
      }
      if (options.signal.aborted) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          requestId,
          admitted: false,
          error: { code: 'peer/aborted', message: 'the old task was stopped and the new message was NOT sent (cancelled)' },
        }
      }
      if (hasRoute) {
        let idle: boolean
        try {
          idle = await waitForIdle(client, requestedTarget, waitMs, options.signal)
        } catch (error) {
          return failureFrom(error, pairing.endpoint)
        }
        if (!idle) {
          return {
            ok: false,
            pending: true,
            alias: pairing.alias,
            sessionId: baseline.target.sessionId,
            requestId,
            admitted: false,
            error: {
              code: 'peer/conflict',
              message: 'the old task was stopped, but the session did not become idle for the route change; the route was NOT changed and the new message was NOT sent',
            },
          }
        }
      }
    }
  }
  if (!resumed && hasRoute && !replaying) {
    if (mode !== 'replace') {
      const busy = baseline.state.latch !== 'idle' || baseline.state.activeDescendants > 0
      if (busy) {
        return {
          ok: false,
          alias: pairing.alias,
          sessionId: baseline.target.sessionId,
          error: { code: 'peer/conflict', message: 'the session is busy; a model switch requires an idle session and no message was sent' },
        }
      }
    }
    if (mode === 'replace' && queuedBefore !== undefined && queuedBefore > 0) {
      return {
        ok: false,
        alias: pairing.alias,
        sessionId: baseline.target.sessionId,
        error: {
          code: 'peer/conflict',
          message: `a route change needs an idle session, but ${String(queuedBefore)} queued message(s) would run next; the route was NOT changed and the new message was NOT sent`,
        },
      }
    }
    try {
      await client.selectModel({
        target: requestedTarget,
        participant,
        requestId: `peer-bridge-route-${createHash('sha256').update(requestId).digest('hex')}`,
        provider: route.provider ?? '',
        model: route.model ?? '',
        ...(route.chain === undefined ? {} : { chain: route.chain }),
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      })
    } catch (error) {
      return failureFrom(error, pairing.endpoint)
    }
  }
  if (!resumed && mode === 'replace' && !replaying) {
    if (canPrepend) {
      prependUsed = true
      replaceNote = queuedBefore === undefined
        ? 'the new message was placed ahead of any queued messages'
        : `the new message was placed ahead of ${String(queuedBefore)} queued message(s)`
    } else if (queuedBefore !== undefined && queuedBefore > 0) {
      replaceNote = `${String(queuedBefore)} queued message(s) run before the new message`
    } else if (queuedBefore === undefined) {
      replaceNote = 'this host does not report queued messages; any queued messages run before the new message'
    }
  }
  if (!createAttempted && Object.keys(options.createRouting).length > 0) {
    return badRequest(resumed
      ? 'peer_ask resume cannot change the model; call peer_switch_model first if the turn needs another route'
      : 'peer_ask model options apply only when this call creates the session; this session already exists — use peer_switch_model to change its model')
  }
  let prompt: PeerPromptValue | undefined
  if (!resumed) {
    warnAskCapabilities(handshake, options.deps, ['prompt-receipts', 'input-disposition'])
    try {
      if (requestedTarget.kind === 'alias') {
        let sessionId = baseline.target.sessionId
        if (options.requestId !== undefined && handshake.capabilities.includes('input-disposition')) {
          const prior = await client.receipt({ alias: dialAlias(pairing), requestId, kind: 'prompt' }, AbortSignal.timeout(HOST_PROBE_TIMEOUT_MS))
          if (prior.found && prior.sessionId !== undefined && prior.sessionId !== sessionId) {
            requestedTarget = { kind: 'session', sessionId: prior.sessionId }
            baseline = await client.state(requestedTarget)
            sessionId = baseline.target.sessionId
          }
        }
        requestedTarget = { kind: 'session', sessionId }
      }
    } catch (error) {
      return { ...failureFrom(error, pairing.endpoint), requestId }
    }
    try {
      prompt = await client.prompt({
        target: requestedTarget,
        participant,
        requestId,
        content: [{ type: 'text', text: options.message }],
        ...(mode === 'steer' ? { mode: 'steer' as const } : {}),
        ...(prependUsed ? { prepend: true } : {}),
        ...(hopCount === undefined ? {} : { hopCount }),
      })
    } catch (error) {
      return lostInputReply(client, 'prompt', dialAlias(pairing), requestId, createRequestId, error)
        ?? { ...failureFrom(error, pairing.endpoint), requestId }
    }
  }
  const input = {
    ...(createAttempted ? { createRequestId } : {}),
    ...(prompt?.disposition === undefined ? {} : { disposition: prompt.disposition }),
    ...(prompt?.terminalState === undefined ? {} : { terminalState: prompt.terminalState }),
    ...(prompt?.replayed === undefined ? {} : { replayed: prompt.replayed }),
    ...(queuedBefore === undefined ? {} : { queuedBefore }),
    ...(prependUsed ? { prepend: true } : {}),
    ...(replaceNote === undefined ? {} : { replaceNote }),
    instanceId: prompt?.instanceId ?? handshake.instanceId,
  }
  const baselineTurn = options.requestId !== undefined || prompt?.replayed === true ? 0 : (baseline.state.lastTurnEnd?.turn ?? 0)
  if (prompt?.disposition === 'cancelled_before_dispatch') {
    return { ...input, ok: false, alias: pairing.alias, sessionId: baseline.target.sessionId, requestId, created, admitted: true }
  }

  const controller = new AbortController()
  // Cards outlive the follow generation when the turn pauses for approval:
  // the agent must be told and the user must still be able to answer.
  const cardsAbort = new AbortController()
  const cardSignal = options.cardSignal ?? options.signal
  const notifiedAsks = new Set<string>()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.waitMs)
  const relayAbort = (): void => { controller.abort() }
  options.signal.addEventListener('abort', relayAbort, { once: true })

  // Mid-follow host death (a sleeping laptop, a cut link) leaves the follow
  // socket open and silent, so no frame ever arrives and the loop would wait
  // out waitMs. The watchdog checks REACHABILITY, never silence: after
  // probeIntervalMs without a frame it makes one cheap unary call; only a host
  // that fails to answer at all ends the follow early. A reachable host that is
  // merely generating keeps the follow alive, and the remote turn is never
  // cancelled — the abort below only tears down this local follow generation.
  let lastFrameAt = Date.now()
  let hostSilent = false
  const watchdog = options.probeIntervalMs > 0
    ? (async (): Promise<void> => {
      while (!controller.signal.aborted) {
        await delay(options.probeIntervalMs, controller.signal)
        if (controller.signal.aborted) return
        if (Date.now() - lastFrameAt < options.probeIntervalMs) continue
        const reachable = await client.probe(requestedTarget, { timeoutMs: HOST_PROBE_TIMEOUT_MS, signal: controller.signal })
        if (controller.signal.aborted) return
        if (!reachable) {
          hostSilent = true
          controller.abort()
          return
        }
      }
    })()
    : undefined

  const asks = new Map<string, AskBridgeRecord>()
  let latch = baseline.state.latch
  let cursor = baseline.cursor
  // The prompt response already proved the host recorded this prompt; the
  // durable `user/message` below only marks which turn carried it.
  const admitted = !resumed
  let terminal: ReturnType<typeof recordTerminal>
  let detached = false
  let approvalPause = false
  let activeDescendants = baseline.state.activeDescendants
  let descendantsExact = baseline.state.descendantsExact
  let pendingNow: readonly PeerPendingAsk[] = baseline.state.pendingAsks
  let pendingAskCount = pendingNow.length
  const answerParts: string[] = []
  let answerTurn: number | undefined
  // Durable seqs already folded: a reconnect snapshot replay must never append
  // the same assistant text twice.
  const seenSeqs = new Set<number>()
  // Causal attribution: assistant text and terminals count only for the turn
  // that carried our admitted prompt (or a later one). A concurrent
  // third-party turn that ends before our `user/message` appears is ignored,
  // and a later turn opened by a different operator's prompt cannot replace
  // our own result (`abandoned`). A resume seeds the floor from the baseline:
  // while the resumed turn is still live the baseline's last terminal is the
  // PREVIOUS turn, so the floor is the next one; once the turn has already
  // settled the baseline's last terminal IS the resumed turn, and seeding it
  // lets the opening snapshot's terminal stand as the result. The replayed
  // admission record refines the floor whenever the snapshot still carries it.
  let admittedTurn: number | undefined = resumed
    ? (baseline.state.latch === 'idle' && baseline.state.lastTurnEnd !== undefined
      ? baseline.state.lastTurnEnd.turn
      : baselineTurn + 1)
    : undefined
  let observedTurn: number | undefined
  let admissionSeen = false
  let abandoned = false
  let quietExpired = false
  let repairing = false
  let quietTimer: ReturnType<typeof setTimeout> | undefined
  const clearQuiet = (): void => {
    if (quietTimer !== undefined) { clearTimeout(quietTimer); quietTimer = undefined }
  }
  const armQuiet = (): void => {
    clearQuiet()
    quietTimer = setTimeout(() => {
      quietExpired = true
      controller.abort()
    }, options.settleMs)
  }
  const settledNow = (): boolean => !repairing && isPeerSessionSettled({
    terminal, latch, activeDescendants, descendantsExact, pendingAskCount,
  })

  // Surface remote asks concurrently: the follow loop keeps processing frames
  // (and therefore notices a terminal, a timeout, or a dead socket) while a
  // local card is open. The in-flight set is capped, and each task's failure
  // is contained so a broken answerer never takes the follow down.
  const inFlight = new Set<Promise<void>>()
  // A remote ask can settle on the peer (another device answered) while its
  // local card is open. The registry pushes a state frame on every settle, so
  // a card whose ask vanished from pendingAsks is withdrawn here instead of
  // staying answerable behind a settled ask.
  const withdrawMissing = (pending: readonly PeerPendingAsk[]): void => {
    const present = new Set(pending.map(ask => ask.askId))
    for (const record of asks.values()) {
      if (present.has(record.askId) || record.withdrawn === true) continue
      if (record.decision !== undefined || record.relay !== undefined) continue
      record.withdrawn = true
      record.note = 'settled elsewhere first (another device answered) — local card dismissed'
      // The target operator answering their own card is the common case. A
      // later answer from us then conflicts with their choice; this notice is
      // the interim engagement update the caller agent sees now.
      options.onEngagement?.({
        type: 'notice',
        notice: {
          kind: 'ask-answered',
          detail: 'the target operator answered the pending ask first',
        },
      })
      record.card.abort(new Error('remote ask settled before the local answer'))
      options.askCards.release(record.askId)
    }
  }
  const watchPausedAsks = (pending: readonly PeerPendingAsk[]): void => {
    const ids = new Set(pending.map(ask => ask.askId))
    if (ids.size === 0) return
    const deadline = Date.now() + PAUSED_ASK_WATCH_MS
    const watchSignal = AbortSignal.any([cardSignal, cardsAbort.signal])
    void (async () => {
      let interval = 500
      while (!watchSignal.aborted && Date.now() < deadline) {
        await sleepUnref(interval, watchSignal)
        if (watchSignal.aborted) break
        try {
          const state = await client.state(requestedTarget)
          const remaining = state.state.pendingAsks
          // Withdraw every ask that vanished, even while a sibling is still pending.
          withdrawMissing(remaining)
          if (!remaining.some(ask => ids.has(ask.askId))) return
        } catch {
          // Transient network failure: retry with backoff until the deadline.
        }
        interval = Math.min(interval * 2, 5_000)
      }
      withdrawMissing([])
    })()
  }
  const surface = (pending: readonly PeerPendingAsk[]): void => {
    const task = surfacePending(
      ctx, client, options.noticesPath, pairing, participant, requestedTarget, pending, asks,
      options.remoteApprovals, AbortSignal.any([cardSignal, cardsAbort.signal]), options.agent, options.askCards,
    ).catch((error: unknown) => {
      ctx.logger?.warn?.(`enpoi-peer-bridge: surfacing remote asks failed: ${errorText(error)}`)
    }).finally(() => { inFlight.delete(task) })
    inFlight.add(task)
  }
  const surfaceFrame = async (pending: readonly PeerPendingAsk[]): Promise<void> => {
    withdrawMissing(pending)
    // Tell the calling agent about each new ask immediately, before any local
    // card can block: a dispatch has no tool result to carry the askId.
    for (const ask of pending) {
      if (notifiedAsks.has(ask.askId)) continue
      notifiedAsks.add(ask.askId)
      options.onEngagement?.({
        type: 'notice',
        notice: {
          kind: 'ask-pending',
          askId: ask.askId,
          detail: askPendingNoticeText(pairing.alias, ask),
        },
      })
    }
    // At the cap, wait for a slot; every task settles on answer, abort, or
    // timeout, so this cannot park the follow indefinitely.
    while (inFlight.size >= MAX_SURFACE_TASKS) await Promise.race(inFlight)
    surface(pending)
  }
  const absorb = (record: PeerEventRecord): void => {
    // The host stores a peer prompt's rpcId as `peer.prompt:"<alias>":<id>`;
    // `recordPromptRequestId` strips that prefix so the caller's own id matches.
    if (recordPromptRequestId(record) === requestId) {
      if (!admissionSeen) {
        admissionSeen = true
        const turn = recordTurn(record) ?? observedTurn
        if (turn !== undefined) admittedTurn = turn
      }
    }
    if (typeof record.seq === 'number') {
      if (seenSeqs.has(record.seq)) return
      seenSeqs.add(record.seq)
    }
    const turn = recordTurn(record)
    // A different operator's prompt claims a later turn: what that turn
    // answers belongs to their run, not ours.
    if (record.type === 'user/message' && admittedTurn !== undefined && recordPromptRequestId(record) !== requestId) {
      const promptTurn = turn ?? observedTurn
      if (promptTurn !== undefined && promptTurn !== admittedTurn && recordSourceKind(record) === 'user') abandoned = true
      // A local human's steer or interruption on the target is forwarded while
      // the engagement is open; the caller's handler drops it after settlement.
      const actor = recordParticipant(record)
      if (recordSourceKind(record) === 'user' && actor?.kind !== 'peer'
        && promptTurn !== undefined && promptTurn >= admittedTurn) {
        options.onEngagement?.({
          type: 'notice',
          notice: {
            kind: promptTurn === admittedTurn ? 'steered' : 'interrupted',
            turn: promptTurn,
            detail: `the target operator ${promptTurn === admittedTurn ? 'steered' : 'interrupted'} the followed turn`,
          },
        })
      }
    }
    if (record.type === 'turn/start' && turn !== undefined) {
      observedTurn = turn
      if (admissionSeen && admittedTurn === undefined) admittedTurn = turn
      return
    }
    // The first turn-bound record after admission is the turn carrying our
    // prompt when the snapshot window cut its `turn/start`.
    if (admittedTurn === undefined && admissionSeen && turn !== undefined) admittedTurn = turn
    // The floor is the admitted turn; before admission the resume seed already
    // names the first candidate, and normal follows reject everything.
    const floor = admittedTurn ?? baselineTurn + 1
    const attributed = admittedTurn !== undefined && turn !== undefined && turn >= admittedTurn
      && (!abandoned || turn <= admittedTurn)
    if (!attributed) return
    if (record.type === 'assistant/message' && turn !== undefined && turn >= floor) {
      const text = recordAssistantText(record)
      if (text !== '') {
        // A later turn REPLACES the previous turn's text, so a fan-out
        // dispatch announcement is superseded by the settled summary.
        if (answerTurn === undefined || turn > answerTurn) {
          answerTurn = turn
          answerParts.length = 0
        }
        if (turn === answerTurn) answerParts.push(text)
      }
      return
    }
    const end = recordTerminal(record)
    if (end !== undefined && end.turn >= floor) {
      // A terminal owns only the text committed for its own turn: a later turn
      // that produced no answer must not report the previous turn's text.
      if (answerTurn !== undefined && answerTurn !== end.turn) {
        answerTurn = undefined
        answerParts.length = 0
      }
      terminal = end
    }
  }
  try {
    for await (const frame of client.follow({ target: requestedTarget }, controller.signal)) {
      lastFrameAt = Date.now()
      if (frame.type === 'gap') {
        repairing = true
        clearQuiet()
        continue
      }
      if (frame.type === 'snapshot') {
        repairing = false
        cursor = frame.cursor
        latch = frame.state.latch
        activeDescendants = frame.state.activeDescendants
        descendantsExact = frame.state.descendantsExact
        pendingNow = frame.state.pendingAsks
        pendingAskCount = pendingNow.length
        for (const record of frame.records) absorb(record)
        await surfaceFrame(pendingNow)
      } else if (frame.type === 'state') {
        cursor = frame.cursor
        latch = frame.state.latch
        activeDescendants = frame.state.activeDescendants
        descendantsExact = frame.state.descendantsExact
        pendingNow = frame.state.pendingAsks
        pendingAskCount = pendingNow.length
        await surfaceFrame(pendingNow)
      } else if (frame.type === 'event') {
        cursor = Math.max(cursor, frame.record.seq)
        absorb(frame.record)
      } else if (frame.type === 'end') {
        // The follow ended cleanly: `closed` means a settled target had nothing
        // left to deliver (the opening snapshot was complete), so no repair is
        // outstanding; `target-detached` is the pairing/session ending.
        if (frame.reason === 'target-detached') detached = true
        else repairing = false
        break
      }
      if (repairing) continue
      // A followed turn blocked on an ask: return the pending asks now instead
      // of holding the caller until waitMs. The caller (or its operator)
      // decides with peer_asks/peer_answer and resumes with the requestId.
      if (latch === 'waiting_approval' && pendingNow.length > 0) {
        approvalPause = true
        break
      }
      // A different operator's prompt opened a later turn after our admitted
      // turn already had its terminal: our result is complete, and continuing
      // would return their answer as ours.
      if (abandoned && terminal !== undefined) break
      if (terminal !== undefined) {
        // Keep following while a child, an ask, or a follow-up turn can still
        // move the session; only a settled state starts the quiet clock.
        if (settledNow()) armQuiet()
        else clearQuiet()
      }
    }
  } catch (error) {
    const gapFailure = error instanceof PeerBridgeError && error.code === 'peer/gap'
    if (gapFailure && terminal !== undefined && !timedOut && !controller.signal.aborted) {
      // A target that settled before the follow opened can close the cold
      // generation after the opening snapshot. That snapshot already carried
      // the terminal (and its answer), so a repair failure must not discard
      // it: confirm the session is quiet once and, when it is, fall through to
      // the result the durable records proved.
      try {
        const confirmed = await client.state(requestedTarget)
        latch = confirmed.state.latch
        activeDescendants = confirmed.state.activeDescendants
        descendantsExact = confirmed.state.descendantsExact
        pendingNow = confirmed.state.pendingAsks
        pendingAskCount = pendingNow.length
        cursor = Math.max(cursor, confirmed.cursor)
      } catch {
        // Without the confirming read the last observed settled signals stand.
      }
      if (!settledNow()) {
        return { ...failureFrom(error, pairing.endpoint), ...input, requestId, admitted, alias: pairing.alias, sessionId: baseline.target.sessionId }
      }
    } else if (!timedOut && !controller.signal.aborted) {
      return { ...failureFrom(error, pairing.endpoint), ...input, requestId, admitted, alias: pairing.alias, sessionId: baseline.target.sessionId }
    }
  } finally {
    clearTimeout(timer)
    clearQuiet()
    options.signal.removeEventListener('abort', relayAbort)
    // The follower is gone (terminal, waitMs, exec abort, or a dead socket).
    // On an approval pause the local cards stay open so the user can still
    // answer after the agent was told; otherwise withdraw them and let the
    // contained tasks settle so the result reports their final decisions.
    controller.abort()
    if (approvalPause) {
      await Promise.allSettled(watchdog === undefined ? [] : [watchdog])
    } else {
      cardsAbort.abort()
      await Promise.allSettled([...inFlight, ...(watchdog === undefined ? [] : [watchdog])])
    }
  }

  // The quiet window aborts the follow, so a frame in flight at the cut can be
  // lost. Confirm the session is still quiet before accepting the terminal.
  if (quietExpired) {
    try {
      const confirmed = await client.state(requestedTarget)
      latch = confirmed.state.latch
      activeDescendants = confirmed.state.activeDescendants
      descendantsExact = confirmed.state.descendantsExact
      pendingAskCount = confirmed.state.pendingAsks.length
      cursor = Math.max(cursor, confirmed.cursor)
    } catch {
      // Without the confirming read the last observed settled signals stand.
    }
  }

  if (hostSilent) {
    return {
      ...input,
      ok: false,
      pending: true,
      status: 'host_unreachable',
      settled: false,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      answer: answerParts.join('\n').trim(),
      asks: askLines(asks),
      pendingAsks: pendingNow.map(askPayload),
      latch,
      cursor,
      note: [
        `the remote host stopped answering mid-turn (no frame for ${String(options.probeIntervalMs)}ms and the reachability probe failed) — it may be asleep`,
        'the remote turn was NOT cancelled and may resume if the host wakes',
        `call peer_ask again with resume: ${JSON.stringify(requestId)} to re-follow`,
      ].join(' — '),
    }
  }

  if (detached) {
    return {
      ...input,
      ok: false,
      pending: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      asks: askLines(asks),
      latch,
      cursor,
      note: 'the remote pairing/session binding disappeared (target-detached)',
    }
  }

  if (approvalPause) {
    watchPausedAsks(pendingNow)
    const ids = pendingNow.map(ask => ask.askId)
    return {
      ...input,
      ok: false,
      pending: true,
      status: 'waiting_approval',
      settled: false,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      asks: askLines(asks),
      pendingAsks: pendingNow.map(askPayload),
      latch,
      cursor,
      note: [
        `the remote turn is waiting_approval on ${String(ids.length)} ask(s): ${ids.join(', ')}`,
        `decide each with peer_asks/peer_answer, then call peer_ask again with resume: ${JSON.stringify(requestId)}`,
        'to follow the same turn to completion (no message is re-sent)',
      ].join(' — '),
    }
  }

  const answer = answerParts.join('\n').trim()
  if (terminal === undefined) {
    return {
      ...input,
      ok: false,
      pending: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      answer,
      asks: askLines(asks),
      latch,
      cursor,
      note: `no terminal within ${String(options.waitMs)}ms — the remote turn is still live (follow it again with peer_ask resume: ${JSON.stringify(requestId)}, or ds peer follow)`,
    }
  }
  if (abandoned && !repairing) {
    return {
      ...input,
      ok: terminal.reason === 'completed',
      settled: true,
      superseded: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      turn: terminal.turn,
      terminal: terminal.reason,
      ...(terminal.error === undefined ? {} : {
        remoteError: {
          code: terminal.error.code ?? 'unknown',
          message: terminal.error.message ?? '',
          provider: terminal.error.provider ?? '',
          model: terminal.error.model ?? '',
        },
      }),
      answer,
      asks: askLines(asks),
      cursor,
      note: `a different operator's prompt opened a later turn after turn ${String(terminal.turn)} ended; returning this turn's own result — follow the alias again to collect the remainder`,
    }
  }
  if (!settledNow()) {
    return {
      ...input,
      ok: false,
      pending: true,
      settled: false,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      turn: terminal.turn,
      terminal: terminal.reason,
      ...(terminal.error === undefined ? {} : {
        remoteError: {
          code: terminal.error.code ?? 'unknown',
          message: terminal.error.message ?? '',
          provider: terminal.error.provider ?? '',
          model: terminal.error.model ?? '',
        },
      }),
      answer,
      asks: askLines(asks),
      latch,
      cursor,
      note: repairing ? 'Peer follow lost continuity; history repair did not finish. Follow again to collect the remainder.'
        : `remote turn ${String(terminal.turn)} ended: ${terminal.reason} but the session was not settled when following stopped (${unsettledSummary(latch, activeDescendants, pendingAskCount)}) — follow again to collect the remainder`,
    }
  }
  if (terminal.reason !== 'completed') {
    return {
      ...input,
      ok: false,
      settled: true,
      alias: pairing.alias,
      sessionId: baseline.target.sessionId,
      created,
      requestId,
      admitted,
      ...(resumed ? { resumed: true } : {}),
      turn: terminal.turn,
      terminal: terminal.reason,
      ...(terminal.error === undefined ? {} : {
        remoteError: {
          code: terminal.error.code ?? 'unknown',
          message: terminal.error.message ?? '',
          provider: terminal.error.provider ?? '',
          model: terminal.error.model ?? '',
        },
      }),
      answer,
      asks: askLines(asks),
      cursor,
      note: `remote turn ${String(terminal.turn)} ended: ${terminal.reason}`,
    }
  }
  return {
    ...input,
    ok: true,
    settled: true,
    alias: pairing.alias,
    sessionId: baseline.target.sessionId,
    created,
    requestId,
    admitted,
    ...(resumed ? { resumed: true } : {}),
    turn: terminal.turn,
    terminal: 'completed',
    answer,
    asks: askLines(asks),
    cursor,
    note: asks.size === 0 ? '' : 'remote asks were raised locally; see asks[] for the decisions relayed',
  }
}

/** Human summary of why the latest terminal did not settle the session. */
function unsettledSummary(latch: string, activeDescendants: number, pendingAskCount: number): string {
  if (activeDescendants > 0) return `${String(activeDescendants)} live descendant(s)`
  if (pendingAskCount > 0) return `${String(pendingAskCount)} pending ask(s)`
  if (latch === 'running') return 'a turn is still running'
  if (latch === 'waiting_subagents') return 'descendants are still settling'
  if (latch === 'waiting_approval') return 'an ask is pending'
  return 'the quiet window had not elapsed'
}

async function surfacePending(
  ctx: Context,
  client: PeerClient,
  noticesPath: string,
  pairing: DialablePairing,
  participant: PeerParticipant,
  target: ReturnType<typeof targetOf>,
  pending: readonly PeerPendingAsk[],
  asks: Map<string, AskBridgeRecord>,
  remoteApprovals: boolean,
  signal: AbortSignal,
  agent: Agent | undefined,
  askCards: LocalAskCards,
): Promise<void> {
  const sessionLabel = target.kind === 'session' ? target.sessionId : pairing.remoteSessionId ?? pairing.alias
  const tasks: Promise<void>[] = []
  for (const ask of pending) {
    if (asks.has(ask.askId) || askCards.has(ask.askId)) continue
    const record: AskBridgeRecord = {
      askId: ask.askId,
      kind: ask.kind,
      ...(ask.kind === 'approval' && ask.toolName !== undefined ? { toolName: ask.toolName } : {}),
      ...(ask.kind === 'approval' && ask.reason !== undefined ? { reason: ask.reason } : {}),
      surfaced: 'notice',
      summary: askSummary(ask),
      card: new AbortController(),
    }
    if (!askCards.register(ask.askId, record.card)) continue
    asks.set(ask.askId, record)
    // The card's lifetime: the follow generation and this one ask. A remote
    // settle aborts only this controller (withdrawMissing), so one settled
    // ask never tears down a sibling card.
    const askSignal = AbortSignal.any([signal, record.card.signal])
    tasks.push(surfaceOneAsk(
      ctx, client, noticesPath, pairing, participant, target, ask, record, askSignal,
      remoteApprovals, agent, sessionLabel,
    ).finally(() => { askCards.release(ask.askId) }))
  }
  await Promise.all(tasks)
}

async function surfaceOneAsk(
  ctx: Context,
  client: PeerClient,
  noticesPath: string,
  pairing: DialablePairing,
  participant: PeerParticipant,
  target: ReturnType<typeof targetOf>,
  ask: PeerPendingAsk,
  record: AskBridgeRecord,
  askSignal: AbortSignal,
  remoteApprovals: boolean,
  agent: Agent | undefined,
  sessionLabel: string,
): Promise<void> {
  if (!remoteApprovals) {
    record.decision = 'unsurfaced'
    record.note = 'remote ask is refused in worker mode: no end-to-end job/fence binding'
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record.note)
    return
  }
  if (ask.kind === 'question') {
    await surfaceQuestion(ctx, client, noticesPath, pairing, participant, target, ask, record, askSignal, agent)
    return
  }
  const approval = ctx.get('approval')
  if (approval === undefined || agent === undefined) {
    record.decision = 'unsurfaced'
    record.note = 'local approval service unavailable; ask recorded as a durable notice and answerable via peer_answer'
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record.note)
    return
  }
  let decision: LocalAskDecision
  try {
    const outcome = await approval.request({
      agent,
      toolName: ask.toolName ?? 'peer.ask',
      reason: askLabel(pairing.alias, sessionLabel, ask, pairFingerprint(pairing)),
      signal: askSignal,
    })
    if (record.withdrawn === true || record.card.signal.aborted) {
      // The remote settled while the local card was open: no relay (it would
      // only race a decided ask) and no notice (settlement is not a refusal).
      record.decision = 'cancelled'
      return
    }
    // A peer answer is one-shot by contract: both standing outcomes degrade
    // to `allowed-once` (never a peer-granted durable grant).
    decision = outcome === 'allowed-always' || outcome === 'allowed-always-broad' ? 'allowed-once' : outcome
    record.surfaced = 'approval'
  } catch {
    if (record.withdrawn === true || record.card.signal.aborted) {
      record.decision = 'cancelled'
      return
    }
    // No open local turn, no answerer, or a withdrawn ask: the remote ask
    // stays answerable through peer_answer and gets a durable notice.
    decision = 'unsurfaced'
  }
  const mapped = localDecisionToPeerAnswer(decision)
  record.decision = decision
  if (mapped.outcome === undefined) {
    record.note = mapped.note
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, mapped.note)
    return
  }
  try {
    await relayAnswer(client, noticesPath, pairing, target, participant, ask, { kind: 'approval', outcome: mapped.outcome }, record, mapped.note)
  } catch (error) {
    const code = error instanceof PeerBridgeError ? error.code : 'unknown'
    record.relay = code === 'peer/conflict' ? 'conflict' : code === 'peer/not-found' ? 'not-found' : 'failed'
    record.note = answerRefusal(error) ?? (code === 'peer/conflict'
      ? 'another participant answered first (peer/conflict) — not retried'
      : `relay failed [${code}]${record.answerRequestId === undefined ? '' : '; reuse the answer request ID with the same decision'}`)
  }
}

async function surfaceQuestion(
  ctx: Context,
  client: PeerClient,
  noticesPath: string,
  pairing: DialablePairing,
  participant: PeerParticipant,
  target: ReturnType<typeof targetOf>,
  ask: PeerPendingAsk,
  record: AskBridgeRecord,
  signal: AbortSignal,
  agent: Agent | undefined,
): Promise<void> {
  const sessionLabel = target.kind === 'session' ? target.sessionId : pairing.remoteSessionId ?? pairing.alias
  const questions = ask.kind === 'question' ? ask.questions ?? [] : []
  const userQuestions = ctx.get('userQuestions')
  if (userQuestions === undefined || questions.length === 0) {
    record.decision = 'unsurfaced'
    record.note = 'local user-questions service unavailable; question ask recorded with its options and answerable via peer_answer'
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record.note)
    return
  }
  let answer: PeerQuestionAnswer
  try {
    // Mirror the approval path: surface the remote question through the local
    // answerer (the following turn's agent when one exists, so a UI scoped to
    // that agent can render it). No answerer or an abort → durable notice.
    answer = await userQuestions.ask({
      questions: questions.map(question => ({
        id: question.id,
        question: question.question,
        ...(question.detail === undefined ? {} : { detail: question.detail }),
        ...(question.header === undefined ? {} : { header: question.header }),
        ...(question.options === undefined
          ? {}
          : { options: question.options.map(option => ({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })) }),
        ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
      })),
      ...(agent === undefined ? {} : { agent }),
      signal,
    })
    if (record.withdrawn === true || record.card.signal.aborted) {
      // The remote settled while the local question was open: no relay and no
      // notice; settlement is not a local refusal.
      record.decision = 'cancelled'
      return
    }
    record.surfaced = 'question'
    record.selected = answer.answers.flatMap(item => item.selected)
  } catch (error) {
    if (record.withdrawn === true || record.card.signal.aborted) {
      record.decision = 'cancelled'
      return
    }
    record.decision = 'unsurfaced'
    record.note = `local question answerer declined (${errorText(error)}); question ask recorded with its options and answerable via peer_answer`
    recordAskNotice(noticesPath, pairing.alias, sessionLabel, ask, record.note)
    return
  }
  try {
    await relayAnswer(client, noticesPath, pairing, target, participant, ask, { kind: 'question', answer }, record, 'local question answered → relayed')
  } catch (error) {
    const code = error instanceof PeerBridgeError ? error.code : 'unknown'
    record.relay = code === 'peer/conflict' ? 'conflict' : code === 'peer/not-found' ? 'not-found' : 'failed'
    record.note = answerRefusal(error) ?? (code === 'peer/conflict'
      ? 'another participant answered first (peer/conflict) — not retried'
      : `relay failed [${code}]${record.answerRequestId === undefined ? '' : '; reuse the answer request ID with the same decision'}`)
  }
}

async function relayAnswer(client: PeerClient, noticesPath: string, pairing: DialablePairing, target: ReturnType<typeof targetOf>, participant: PeerParticipant,
  ask: PeerPendingAsk, answer: Parameters<PeerClient['answer']>[0]['answer'], record: AskBridgeRecord, note: string): Promise<void> {
  const askId = ask.askId
  const requestId = recordAnswerId(dirname(noticesPath), pairing, participant, askId)
  record.answerRequestId = requestId
  const result = await client.answer({ target, participant, askId, requestId, answer, ...relayAnswerExtras(ask) })
  if (result.accepted !== true || result.settled !== true) {
    record.relay = 'failed'
    record.note = 'The host did not confirm answer settlement.'
    return
  }
  record.relay = 'settled'
  record.note = result.replayed === true ? 'the host replayed the recorded answer; no new decision was delivered' : note
}

function recordAnswerId(directory: string, pairing: DialablePairing, participant: PeerParticipant, askId: string): string {
  const fingerprint = createHash('sha256').update(JSON.stringify([pairing.endpoint, pairing.alias, participant.device, participant.name, askId])).digest('hex')
  const requestId = `peer-bridge-answer-${fingerprint}`
  const store = join(directory, 'answer-requests')
  mkdirSync(store, { recursive: true, mode: 0o700 })
  try {
    writeFileSync(join(store, fingerprint), `${requestId}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  return requestId
}

function answerRefusal(error: unknown): string | undefined {
  if (!(error instanceof PeerBridgeError)) return undefined
  switch (error.details.reason) {
    case 'request-id-reuse': return 'This answer request ID belongs to a different decision. Do not retry with changed answers.'
    case 'ask-already-settled': return 'The ask was already settled; this answer did not settle it.'
    case 'stale-generation': return 'The worker restarted; this ask is no longer answerable. Do not retry.'
    case 'ask-expired': return 'The ask expired (including after a worker restart) and is no longer answerable. Do not retry.'
    case 'ask-not-found': return 'The host no longer has this ask for the selected session. Read peer_asks before taking another action.'
    case 'ask-store-unavailable': return 'The host ask journal is unavailable; no answer was confirmed.'
    case 'needs-user': return 'This ask needs the user. Ask your user for a decision, then call peer_answer again with userConfirmed: true.'
    case 'ask-write-failed': return 'The host could not persist the answer; reuse the same request ID and decision if retrying.'
    default: return undefined
  }
}

function recordAskNotice(path: string, alias: string, sessionId: string, ask: PeerPendingAsk, note: string): void {
  const notice: AskNotice = {
    at: Date.now(),
    alias,
    sessionId,
    askId: ask.askId,
    kind: ask.kind,
    ...(ask.kind === 'approval' && ask.toolName !== undefined ? { toolName: ask.toolName } : {}),
    ...(ask.kind === 'approval' && ask.reason !== undefined ? { reason: ask.reason } : {}),
    ...(ask.kind === 'question' ? { questions: ask.questions ?? [] } : {}),
    note,
  }
  appendAskNotice(path, notice)
}

// ── Resolution helpers ───────────────────────────────────────────────────────

/** Build the synthetic caller pairing that routes in-process to this host. */
function localPairingOf(target: LocalTarget): DialablePairing {
  const pairing = {
    alias: 'self',
    peer: target.device(),
    endpoint: target.endpoint,
    exposure: 'debug',
    create: {},
  } as DialablePairing
  ;(pairing as unknown as Record<symbol, unknown>)[LOCAL_PAIRING] = target
  return pairing
}

/** Pending-question schema shared by peer_status and peer_read outputs. */
function questionSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      askId: { type: 'string' },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            question: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
            multiSelect: { type: 'boolean' },
          },
          required: ['id', 'question', 'options'],
        },
      },
    },
    required: ['askId', 'questions'],
  }
}

/** The first pending question ask, normalized to `{askId, questions[]}`. */
function pendingQuestionOf(asks: readonly PeerPendingAsk[]): Record<string, unknown> | undefined {
  const question = asks.find(ask => ask.kind === 'question')
  if (question === undefined) return undefined
  return {
    askId: question.askId,
    questions: (question.questions ?? []).map(item => ({
      id: item.id,
      question: item.question,
      options: (item.options ?? []).map(option => option.label),
      ...(item.multiSelect === true ? { multiSelect: true } : {}),
    })),
  }
}

/** Normalize latch + pending asks + last turn reason to the tool-facing status vocabulary. */
function statusFromLatch(latch: string, pendingAsks: readonly PeerPendingAsk[], lastTurnReason?: string): string {
  if (latch === 'running' || latch === 'waiting_subagents') return 'running'
  if (latch === 'waiting_approval' || pendingAsks.some(ask => ask.kind === 'question')) return 'waiting_for_user'
  if (lastTurnReason === 'error' || lastTurnReason === 'failed') return 'failed'
  return 'idle'
}

/** Collect unique workspace labels from a session listing page. */
function workspacesOf(page: unknown): string[] {
  const record = narrow(page)
  const rows = Array.isArray(record.sessions) ? record.sessions as Record<string, unknown>[] : []
  const names = new Set<string>()
  for (const row of rows) {
    const entry = narrow(row)
    const label = typeof entry.workspaceTitle === 'string' && entry.workspaceTitle !== ''
      ? entry.workspaceTitle
      : typeof entry.workspaceId === 'string' ? entry.workspaceId : undefined
    if (label !== undefined && label !== '') names.add(label)
  }
  return [...names]
}

/** Offline failure stored in the short-lived device probe cache. */
type ProbeFailure = ToolFailure['error'] & { readonly lastSeen?: string }

/** One cached offline probe failure for a paired device. */
interface OfflineProbeEntry {
  readonly until: number
  readonly error: ProbeFailure
}

/** Per-device probe policy and short-lived offline cache shared by fan-out tools. */
interface DeviceProbeOptions {
  readonly probeTimeoutMs: number
  readonly offlineCacheMs: number
  readonly offlineCache: Map<string, OfflineProbeEntry>
}

/** Outcome of one bounded device probe. */
type ProbeOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ProbeFailure }

/**
 * Run one probe against a paired device. The short shared budget covers only
 * reaching it; once `reached` is called the device gets a longer budget for the
 * work itself, and running out of that is reported as slow, never as offline.
 * This computer needs no reaching. Only an unreachable device is cached.
 */
async function probePairingWithinBudget<T>(
  pairing: DialablePairing,
  options: DeviceProbeOptions,
  run: (signal: AbortSignal, reached: () => void) => Promise<T>,
): Promise<ProbeOutcome<T>> {
  const key = `${pairing.alias}\u0000${pairing.endpoint}`
  const cached = options.offlineCache.get(key)
  if (cached !== undefined) {
    if (cached.until > Date.now()) return { ok: false, error: { ...cached.error } }
    options.offlineCache.delete(key)
  }
  const controller = new AbortController()
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectDeadline: (error: Error) => void = () => {}
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject })
  // The deadline may fire after the probe already settled the race.
  deadline.catch(() => {})
  const arm = (ms: number, error: PeerBridgeError): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      if (settled) return
      controller.abort(error)
      rejectDeadline(error)
    }, ms)
    timer.unref?.()
  }
  const reached = (): void => {
    if (settled || controller.signal.aborted) return
    arm(DEVICE_WORK_TIMEOUT_MS, new PeerBridgeError(
      'peer/timeout',
      `${targetNameOf(pairing)} is online but did not finish within ${String(DEVICE_WORK_TIMEOUT_MS / 1000)} seconds`,
      pairing.endpoint,
      { endpoint: pairing.endpoint, reason: 'device-slow' },
    ))
  }
  if (isLocalPairing(pairing)) {
    reached()
  } else if (options.probeTimeoutMs > 0) {
    arm(options.probeTimeoutMs, new PeerBridgeError(
      'peer/target-unreachable',
      `peer probe timed out after ${String(options.probeTimeoutMs)}ms`,
      pairing.endpoint,
      { endpoint: pairing.endpoint, reason: 'status-probe-timeout' },
    ))
  }
  try {
    const value = await Promise.race([run(controller.signal, reached), deadline])
    options.offlineCache.delete(key)
    return { ok: true, value }
  } catch (error) {
    const failure = failureFrom(error, pairing.endpoint).error as ProbeFailure
    if (options.offlineCacheMs > 0 && failure.code === 'device_offline' && !isLocalPairing(pairing)) {
      options.offlineCache.set(key, { until: Date.now() + options.offlineCacheMs, error: failure })
    }
    return { ok: false, error: failure }
  } finally {
    settled = true
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Probe one paired device for the device list with a hard deadline. */
async function probeDeviceStatus(
  pairing: DialablePairing,
  localDevice: string | undefined,
  config: ResolvedConfig,
  deps: BridgeDeps,
  options: DeviceProbeOptions,
): Promise<Record<string, unknown>> {
  const outcome = await probePairingWithinBudget(pairing, options, async (signal, reached) => {
    const client = makeClient(pairing, config, localDevice, deps)
    const handshake = await client.handshake(signal)
    reached()
    if (!handshake.capabilities.includes('session-discovery')) return []
    try {
      return workspacesOf(await client.sessions({ alias: dialAlias(pairing), limit: 100 }, signal))
    } catch {
      // Workspace listing is best-effort on an online device.
      return []
    }
  })
  const entry: Record<string, unknown> = {
    id: pairing.alias, name: targetNameOf(pairing), alias: pairing.alias, online: outcome.ok, workspaces: outcome.ok ? outcome.value : [],
  }
  if (!outcome.ok) {
    entry.error = outcome.error
    const lastSeen = outcome.error.lastSeen ?? lastSeenByEndpoint.get(pairing.endpoint)
    if (lastSeen !== undefined) entry.lastSeen = lastSeen
  }
  return entry
}

/**
 * `peer_status` with no target: known devices with online state, workspaces,
 * and lastSeen. Every paired device is probed in parallel under one short
 * per-device budget, and recent offline results are cached so a repeated call
 * with unreachable devices still answers promptly.
 */
async function listDevicesStatus(
  pairingsPath: string,
  config: ResolvedConfig,
  deps: BridgeDeps,
  options: DeviceProbeOptions,
): Promise<Record<string, unknown>> {
  const localTarget = localTargets.get(pairingsPath)
  const deviceName = localTarget?.device() ?? config.device ?? 'local'
  let document: PairingDocument | undefined
  try {
    document = readPairingDocument(pairingsPath)
  } catch {
    document = undefined
  }
  const localDevice = document?.device !== undefined && document.device !== '' ? document.device : deviceName
  const selfProbe = (async (): Promise<Record<string, unknown> | undefined> => {
    if (localTarget === undefined) return undefined
    const pairing = localPairingOf(localTarget)
    const online = localTarget.service() !== undefined
    const entry: Record<string, unknown> = {
      id: 'self', name: deviceName, alias: 'self', online, local: true, workspaces: [],
    }
    if (online) {
      try {
        const client = makeClient(pairing, config, deviceName, deps)
        entry.workspaces = workspacesOf(await client.sessions({ alias: 'self', limit: 100 }))
      } catch {
        // Workspace listing is best-effort; online stays true from the service probe.
      }
    }
    return entry
  })()
  const remoteProbes = (document === undefined ? [] : callerPairings(document))
    .map(async pairing => await probeDeviceStatus(pairing, localDevice, config, deps, options))
  const fileAliases = new Set(document === undefined ? [] : callerPairings(document).map(pairing => pairing.alias))
  const stickProbes = listStickTargets(pairingsPath)
    .filter(target => !fileAliases.has(target.name))
    .map(async (target) => {
    if (!target.online) {
      return {
        id: target.name,
        name: target.stickName,
        alias: target.name,
        online: false,
        workspaces: [],
        error: { code: 'peer/target-unreachable', message: 'PC not connected' },
      } as Record<string, unknown>
    }
    return await probeDeviceStatus(stickPairingOf(target), localDevice, config, deps, options)
  })
  const [selfEntry, remoteEntries] = await Promise.all([selfProbe, Promise.all([...remoteProbes, ...stickProbes])])
  const devices: Record<string, unknown>[] = [
    ...(selfEntry === undefined ? [] : [selfEntry]),
    ...remoteEntries,
  ]
  return { ok: true, device: deviceName, devices }
}

/** One listing target set: dialable pairings plus offline-stick error rows. */
interface ListingTargets {
  readonly dialable: readonly DialablePairing[]
  readonly offlineStickRows: readonly Record<string, unknown>[]
  readonly deviceLabel: string
}

/** This host's own device name for listings. */
function localDeviceNameOf(pairingsPath: string, config: ResolvedConfig, document: PairingDocument): string {
  const localTarget = localTargets.get(pairingsPath)
  return localTarget?.device() ?? config.device ?? (document.device !== '' ? document.device : 'local')
}

/**
 * Resolve the targets a listing covers. With no filter that is this host
 * (self), every paired device, and every USB stick target (online sticks are
 * dialable; offline sticks become per-device error rows). With a filter it is
 * exactly the named target. A missing pairing document is the normal
 * no-device state and still yields the self target.
 */
function listingTargets(
  pairingsPath: string,
  config: ResolvedConfig,
  document: PairingDocument,
  filterRaw: string | undefined,
): ListingTargets {
  if (filterRaw !== undefined) {
    const pairing = resolveEntry(pairingsPath, filterRaw).pairing
    return { dialable: [pairing], offlineStickRows: [], deviceLabel: targetNameOf(pairing) }
  }
  const localTarget = localTargets.get(pairingsPath)
  const self = localTarget === undefined ? [] : [localPairingOf(localTarget)]
  const file = callerPairings(document)
  const fileAliases = new Set(file.map(pairing => pairing.alias))
  const sticks = listStickTargets(pairingsPath).filter(target => !fileAliases.has(target.name))
  const online = sticks.filter(target => target.online).map(target => stickPairingOf(target))
  const offline = sticks.filter(target => !target.online).map((target): Record<string, unknown> => ({
    alias: target.name,
    peer: target.stickName,
    endpoint: 'usb-stick relay',
    exposure: '',
    sessionId: '',
    remoteSessionId: '',
    running: false,
    shared: false,
    participants: [],
    bound: false,
    summary: '',
    error: { code: 'peer/target-unreachable', message: 'PC not connected' },
  }))
  const dialable = [...self, ...file, ...online]
  const deviceLabel = dialable.length === 1
    ? targetNameOf(dialable[0]!)
    : (document.device !== '' ? document.device : localDeviceNameOf(pairingsPath, config, document))
  return { dialable, offlineStickRows: offline, deviceLabel }
}

/** Structural view of the local session controller digest seam. */
interface LocalDigestService {
  digest?(request: { readonly sessionId: string; readonly recentTools?: number }): Promise<unknown>
}

/** Read the local session digest directly (self target, no debug gate). */
async function localDigestOf(ctx: Context, sessionId: string): Promise<Record<string, unknown> | undefined> {
  try {
    const service = (ctx as unknown as { get?: (key: string) => unknown }).get?.('sessionController') as LocalDigestService | undefined
    if (typeof service?.digest !== 'function') return undefined
    return narrow(await service.digest({ sessionId, recentTools: 20 }))
  } catch {
    return undefined
  }
}

/** The local Workspace registry's archived session ids, when mounted. */
function localArchivedSessionIds(ctx: Context): ReadonlySet<string> {
  try {
    const registry = (ctx as unknown as { get?: (key: string) => unknown }).get?.('workspaceRegistry') as
      | { readonly archivedSessionIds?: readonly string[] }
      | undefined
    return new Set(Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [])
  } catch {
    return new Set()
  }
}

/** Ask a paired device's side chat; an older device reports the missing capability instead of a lost call. */
async function peekRemote(
  client: PeerClient,
  request: { readonly sessionId: string; readonly participant: PeerParticipant; readonly question: string } & Record<string, unknown>,
): Promise<unknown> {
  const handshake = await client.handshake()
  if (!handshake.capabilities.includes('session-peek')) {
    throw new PeerBridgeError('peer/capability-missing', 'this target has no side chat for paired devices; update it', '', {})
  }
  const { sessionId, ...rest } = request
  return client.callNamespace('peer', 'peek', { ...rest, target: { kind: 'session', sessionId } })
}

/** Readable model route; a chain-only selection has no provider or model of its own. */
function modelLabel(model: { readonly provider: string; readonly model: string; readonly chain?: string }): string {
  if (model.provider === '' && model.model === '') return model.chain ?? ''
  return `${model.provider}/${model.model}${model.chain === undefined ? '' : ` (${model.chain})`}`
}

/** Local full-text session search ids, or why the search could not answer. */
async function localSearchSessionIds(
  ctx: Context,
  query: string,
): Promise<{ readonly ids: ReadonlySet<string> } | { readonly failure: ProbeFailure }> {
  try {
    const service = (ctx as unknown as { get?: (key: string) => unknown }).get?.('sessionQuery') as
      | { searchSessions?: (request: { readonly query: string; readonly eventFilters?: readonly unknown[]; readonly limit?: number; readonly cursor?: string }) => Promise<unknown> }
      | undefined
    if (typeof service?.searchSessions !== 'function') {
      return { failure: { code: 'peer/capability-missing', message: 'content search not available on this host' } }
    }
    const ids = new Set<string>()
    let cursor: string | undefined
    for (let pages = 0; pages < FIND_MAX_PAGES; pages += 1) {
      let answer: unknown
      try {
        answer = await service.searchSessions({
          query,
          // Chat messages only, as on a paired device.
          eventFilters: [
            { kind: 'type', values: ['user/message', 'assistant/message'] },
            { kind: 'surface', values: ['current'] },
          ],
          limit: FIND_PAGE_SIZE,
          ...(cursor === undefined ? {} : { cursor }),
        })
      } catch (error) {
        // The index changed between two pages; start over within the page budget.
        if (cursor === undefined || narrow(error).code !== 'SESSION_QUERY_STALE_CURSOR') throw error
        ids.clear()
        cursor = undefined
        continue
      }
      const page = narrow(answer)
      const items = Array.isArray(page.items) ? page.items as Record<string, unknown>[] : []
      for (const item of items) {
        const header = narrow(item.header)
        if (typeof header.id === 'string') ids.add(header.id)
      }
      const next = page.nextCursor
      if (typeof next !== 'string' || next === '') break
      cursor = next
    }
    return { ids }
  } catch (error) {
    // Keep the reason: an index still building only needs a retry.
    return { failure: { code: 'peer/unavailable', message: `content search failed: ${errorText(error)}` } }
  }
}

/** Latest assistant text of a local child session, when its log is readable. */
function localChildLatestOutput(ctx: Context, childId: string): string | undefined {
  try {
    const sessions = (ctx as unknown as { get?: (key: string) => unknown }).get?.('sessions') as
      | { get?: (id: string) => { snapshotEvents?: () => readonly { type?: string; data?: unknown }[] } | undefined }
      | undefined
    const events = sessions?.get?.(childId)?.snapshotEvents?.() ?? []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'assistant/message') continue
      const data = narrow(event.data)
      const message = narrow(data.message)
      const content = Array.isArray(message.content) ? message.content as Record<string, unknown>[] : []
      const text = content.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => String(block.text)).join('\n').trim()
      if (text !== '') return text.slice(0, 2000)
    }
  } catch {
    // A child without a readable log has no latest output to report.
  }
  return undefined
}

/** One backward message page read from the target's durable log. */
interface ReadMessagePageResult {
  readonly messages: Record<string, unknown>[]
  readonly hasMore: boolean
  readonly nextCursor?: string
}

/**
 * Read one backward page of user/assistant messages. `beforeExclusive` is an
 * exclusive sequence bound (the next page starts strictly before it); omitted
 * starts at the current log end. Pages containing only tool events are skipped
 * until enough messages are collected or the log ends.
 */
async function readMessagePage(
  client: PeerClient,
  target: ReturnType<typeof targetOf>,
  beforeExclusive: number | undefined,
  limit: number,
  maxChars: number,
): Promise<ReadMessagePageResult> {
  let cursor: number | undefined
  if (beforeExclusive !== undefined) {
    cursor = beforeExclusive - 1
  } else {
    const state = narrow(await client.state(target))
    if (typeof state.cursor === 'number' && Number.isSafeInteger(state.cursor) && state.cursor >= 0) cursor = state.cursor
  }
  if (cursor === undefined || cursor < 0) return { messages: [], hasMore: false }
  const collected: Array<{ readonly message: Record<string, unknown>; readonly seq?: number }> = []
  let oldestConsumed: number | undefined
  let hasMore = false
  let pages = 0
  const MAX_PAGES = 20
  while (pages < MAX_PAGES) {
    pages += 1
    const page = narrow(await client.page({ target, throughSeq: cursor, maxMessages: Math.min(limit * 4, 400) }))
    const records = Array.isArray(page.records) ? page.records as Record<string, unknown>[] : []
    hasMore = page.hasMore === true
    if (records.length === 0) break
    const seqs = records.map(record => typeof record.seq === 'number' ? record.seq : undefined).filter((seq): seq is number => seq !== undefined)
    const pageOldest = seqs.length > 0 ? Math.min(...seqs) : undefined
    const pageMessages: Array<{ readonly message: Record<string, unknown>; readonly seq?: number }> = []
    for (const record of records) {
      const type = record.type
      if (type !== 'user/message' && type !== 'assistant/message') continue
      const data = narrow(record.data)
      const content = type === 'user/message'
        ? (Array.isArray(data.content) ? data.content : [])
        : (Array.isArray(narrow(data.message).content) ? narrow(data.message).content as unknown[] : [])
      const text = (content as Record<string, unknown>[]).map(block => block?.type === 'text' && typeof block.text === 'string' ? block.text : '').join('\n')
      if (text.trim() === '') continue
      const truncated = text.length > maxChars
      pageMessages.push({
        message: {
          role: type === 'user/message' ? 'user' : 'assistant',
          text: truncated ? text.slice(0, maxChars) : text,
          ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
          ...(typeof record.time === 'number' ? { time: record.time } : {}),
          ...(truncated ? { truncated: true } : {}),
        },
        ...(typeof record.seq === 'number' ? { seq: record.seq } : {}),
      })
    }
    collected.unshift(...pageMessages)
    if (pageOldest !== undefined) oldestConsumed = pageOldest
    if (collected.length >= limit) break
    if (!hasMore || pageOldest === undefined || pageOldest <= 0) break
    if (pageOldest >= cursor) break
    cursor = pageOldest - 1
  }
  let kept = collected
  let nextCursor: string | undefined
  if (collected.length > limit) {
    kept = collected.slice(-limit)
    const seq = kept[0]?.seq ?? oldestConsumed
    if (seq !== undefined && seq > 0) nextCursor = String(seq)
  } else if (hasMore && oldestConsumed !== undefined && oldestConsumed > 0) {
    nextCursor = String(oldestConsumed)
  }
  return {
    messages: kept.map(entry => entry.message),
    hasMore: nextCursor !== undefined,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  }
}

/** Resolve a session name/title to one session id, or report the candidates. */
async function resolveSessionName(
  client: PeerClient,
  pairing: DialablePairing,
  name: string,
): Promise<{ readonly ok: true; readonly sessionId: string } | { readonly ok: false; readonly message: string }> {
  const handshake = await client.handshake()
  if (!handshake.capabilities.includes('session-discovery')) {
    return { ok: false, message: 'this target does not support session discovery, so a session name cannot be resolved; pass sessionId' }
  }
  const needle = name.toLowerCase()
  const exact: Array<{ readonly sessionId: string; readonly title?: string }> = []
  const partial: Array<{ readonly sessionId: string; readonly title?: string }> = []
  let cursor: string | undefined
  let pages = 0
  let cutShort = false
  for (;;) {
    if (pages >= FIND_MAX_PAGES) {
      cutShort = true
      break
    }
    pages += 1
    const page = await client.sessions({
      alias: dialAlias(pairing),
      query: name,
      limit: FIND_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const entry of page.sessions) {
      const title = (entry.title ?? '').toLowerCase()
      const row = { sessionId: entry.sessionId, ...(entry.title === undefined ? {} : { title: entry.title }) }
      if (title === needle) exact.push(row)
      else if (title.includes(needle)) partial.push(row)
    }
    if (exact.length > 10 || partial.length > 10) {
      cutShort = true
      break
    }
    if (page.nextCursor === undefined) break
    cursor = page.nextCursor
  }
  const matches = exact.length > 0 ? exact : partial
  if (matches.length === 1) return { ok: true, sessionId: matches[0]!.sessionId }
  if (matches.length === 0) {
    return {
      ok: false,
      message: `no session on ${pairing.alias} matches ${JSON.stringify(name)}${cutShort ? ' (search stopped after the page bound; more sessions may exist)' : ''}`,
    }
  }
  const candidates = matches.slice(0, 10).map(entry => `${entry.sessionId}${entry.title === undefined ? '' : ` (${entry.title})`}`).join(', ')
  return {
    ok: false,
    message: `session name ${JSON.stringify(name)} is ambiguous on ${pairing.alias}; candidates: ${candidates}${cutShort ? ' (search stopped after the page bound; more candidates may exist)' : ''}`,
  }
}

function resolveEntry(pairingsPath: string, alias: string): { readonly pairing: DialablePairing; readonly document: PairingDocument } {
  if (isLocalAlias(alias)) {
    const target = localTargets.get(pairingsPath)
    if (target === undefined) {
      throw new PeerBridgeError('peer/unavailable', 'no local peer target is registered for this bridge', LOCAL_ENDPOINT, { reason: 'local-unavailable' })
    }
    const pairing = localPairingOf(target)
    const document: PairingDocument = { version: 1, device: pairing.peer, pairings: [pairing] }
    return { pairing, document }
  }
  return resolveCallerTarget(pairingsPath, alias)
}

/**
 * Resolve the Session a tool call acts on: the named Session, else the
 * pairing pin or alias binding.
 * @param pairing - resolved caller pairing.
 * @param sessionId - Session named by the call, when given.
 * @returns the wire target.
 */
function sessionTargetOf(pairing: DialablePairing, sessionId: string | undefined): ReturnType<typeof targetOf> {
  return sessionId === undefined ? targetOf(pairing) : { kind: 'session', sessionId }
}

function targetOf(pairing: DialablePairing): { readonly kind: 'alias'; readonly alias: string } | { readonly kind: 'session'; readonly sessionId: string } {
  return pairing.remoteSessionId === undefined
    ? { kind: 'alias', alias: dialAlias(pairing) }
    : { kind: 'session', sessionId: pairing.remoteSessionId }
}


function participantOf(config: ResolvedConfig, document: PairingDocument, pairing: DialablePairing): PeerParticipant {
  const name = config.device !== undefined && config.device !== ''
    ? config.device
    : (document.device !== '' ? document.device : 'local')
  return { kind: 'peer', name: config.participantName ?? name, device: callerDevice(pairing, name) }
}

function makeClient(pairing: DialablePairing, config: ResolvedConfig, device?: string, deps: BridgeDeps = {}): PeerClient {
  const local = (pairing as unknown as Record<symbol, unknown>)[LOCAL_PAIRING] as LocalTarget | undefined
  if (local !== undefined) {
    return new LocalPeerClient(local, config.device ?? device ?? local.device()) as unknown as PeerClient
  }
  return buildPeerClient(pairing, {
    pairingsPath: config.pairingsPath,
    device: config.device ?? (device !== undefined && device !== '' ? device : undefined) ?? pairing.peer,
    ...(config.maxReconnects === undefined ? {} : { maxReconnects: config.maxReconnects }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.webSocket === undefined ? {} : { webSocket: deps.webSocket }),
    ...(deps.onWarning === undefined ? {} : { onWarning: deps.onWarning }),
    ...(deps.onCompatibilityWarning === undefined ? {} : { onCompatibilityWarning: deps.onCompatibilityWarning }),
    onContact: () => { noteContact(pairing.endpoint) },
  })
}

function narrow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null ? args as Record<string, unknown> : {}
}

/**
 * The failure value a capability-gated tool returns when the peer host does not
 * advertise what the call needs, instead of forwarding an opaque refusal.
 * @param capabilities - the host's advertised capabilities.
 * @param capability - the capability the tool needs (`model-discovery` / `model-switch`).
 * @returns the failure value, or undefined when the host advertises it.
 */
function capabilityGap(capabilities: readonly string[], capability: string): ToolFailure | undefined {
  if (capabilities.includes(capability)) return undefined
  return { ok: false, error: { code: 'peer/capability-missing', message: `host does not advertise ${capability}; upgrade the host` } }
}

/** One validated tool argument: the value, or the reason it is malformed. */
type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

/**
 * Read an optional non-empty string argument.
 * @param name - argument name for the failure text.
 * @param value - the raw tool argument.
 * @returns the parsed value, undefined when absent, or the malformed reason.
 */
function nonEmptyTextOf(name: string, value: unknown): Parsed<string> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, message: `${name} must be a non-empty string` }
  return { ok: true, value: value.trim() }
}

/**
 * Read an optional positive-integer argument; the peer clamps an oversized one.
 * @param name - argument name for the failure text.
 * @param value - the raw tool argument.
 * @returns the parsed value, undefined when absent, or the malformed reason.
 */
function positiveIntegerOf(name: string, value: unknown): Parsed<number> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return { ok: false, message: `${name} must be a positive integer` }
  return { ok: true, value }
}

/**
 * Build the optional discovery filter from the raw arguments.
 * @param request - the raw tool arguments.
 * @returns the filter (absent when neither flag was set) or the malformed reason.
 */
function modelsFilterOf(request: Record<string, unknown>): Parsed<{ readonly zeroPrice?: boolean; readonly tools?: boolean }> | undefined {
  const filter: { zeroPrice?: boolean; tools?: boolean } = {}
  for (const name of ['zeroPrice', 'tools'] as const) {
    const raw = request[name]
    if (raw === undefined) continue
    if (typeof raw !== 'boolean') return { ok: false, message: `${name} must be a boolean` }
    if (raw) filter[name] = true
  }
  return Object.keys(filter).length === 0 ? undefined : { ok: true, value: filter }
}

/**
 * Validate the switch tool's route arguments: provider and model travel
 * together, and at least one of a route or a chain is required.
 * @param request - the raw tool arguments.
 * @returns the route fields, or the malformed reason.
 */
function switchRouteOf(request: Record<string, unknown>):
  Parsed<{ readonly provider?: string; readonly model?: string; readonly chain?: string; readonly reasoningEffort?: string }> {
  const provider = nonEmptyTextOf('provider', request.provider)
  const model = nonEmptyTextOf('model', request.model)
  const chain = nonEmptyTextOf('chain', request.chain)
  const effort = nonEmptyTextOf('reasoningEffort', request.reasoningEffort)
  for (const parsed of [provider, model, chain, effort]) {
    if (parsed !== undefined && !parsed.ok) return parsed
  }
  const providerValue = provider?.ok === true ? provider.value : undefined
  const modelValue = model?.ok === true ? model.value : undefined
  const chainValue = chain?.ok === true ? chain.value : undefined
  const effortValue = effort?.ok === true ? effort.value : undefined
  if ((providerValue === undefined) !== (modelValue === undefined)) {
    return { ok: false, message: 'peer_switch_model needs provider and model together' }
  }
  if (providerValue === undefined && chainValue === undefined) {
    return { ok: false, message: 'peer_switch_model needs provider+model or a chain' }
  }
  if (effortValue !== undefined && providerValue === undefined && chainValue === undefined) {
    return { ok: false, message: 'a reasoning effort needs a route or a chain to apply to' }
  }
  return {
    ok: true,
    value: {
      ...(providerValue === undefined ? {} : { provider: providerValue }),
      ...(modelValue === undefined ? {} : { model: modelValue }),
      ...(chainValue === undefined ? {} : { chain: chainValue }),
      ...(effortValue === undefined ? {} : { reasoningEffort: effortValue }),
    },
  }
}

/**
 * Validate the optional `limits` argument a worker job also accepts. On an
 * ordinary host only the total-token ceiling is enforceable (the target has no
 * job binding for step/tool/wall limits), so those are refused rather than
 * silently ignored; the host applies the same positive-integer validation.
 */
function createLimitsOf(value: unknown):
  Parsed<{ readonly maxTotalTokens?: number }> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'limits must be an object' }
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key === 'maxTotalTokens') continue
    return { ok: false, message: `limits.${key} is a worker-job limit and is not enforceable through a peer ask/dispatch on this host` }
  }
  const ceiling = positiveIntegerOf('limits.maxTotalTokens', record.maxTotalTokens)
  if (ceiling !== undefined && !ceiling.ok) return ceiling
  const maxTotalTokens = ceiling?.ok === true ? ceiling.value : undefined
  return maxTotalTokens === undefined ? { ok: true, value: {} } : { ok: true, value: { maxTotalTokens } }
}

/**
 * Validate the optional create-time routing arguments `peer_ask` forwards when
 * it creates a session.
 * @param request - the raw tool arguments.
 * @returns the create fields (empty when none were named), or the malformed reason.
 */
function askCreateRoutingOf(request: Record<string, unknown>):
  Parsed<{ readonly provider?: string; readonly model?: string; readonly chain?: string; readonly reasoningEffort?: string; readonly maxTotalTokens?: number }> {
  const provider = nonEmptyTextOf('provider', request.provider)
  const model = nonEmptyTextOf('model', request.model)
  const chain = nonEmptyTextOf('chain', request.chain)
  const effort = nonEmptyTextOf('reasoningEffort', request.reasoningEffort)
  const ceiling = positiveIntegerOf('maxTotalTokens', request.maxTotalTokens)
  for (const parsed of [provider, model, chain, effort, ceiling]) {
    if (parsed !== undefined && !parsed.ok) return parsed
  }
  const providerValue = provider?.ok === true ? provider.value : undefined
  const modelValue = model?.ok === true ? model.value : undefined
  const chainValue = chain?.ok === true ? chain.value : undefined
  const effortValue = effort?.ok === true ? effort.value : undefined
  const ceilingValue = ceiling?.ok === true ? ceiling.value : undefined
  if ((providerValue === undefined) !== (modelValue === undefined)) {
    return { ok: false, message: 'peer_ask needs provider and model together' }
  }
  if (effortValue !== undefined && providerValue === undefined && chainValue === undefined) {
    return { ok: false, message: 'a reasoning effort needs provider+model or a chain to apply to' }
  }
  return {
    ok: true,
    value: {
      ...(providerValue === undefined ? {} : { provider: providerValue }),
      ...(modelValue === undefined ? {} : { model: modelValue }),
      ...(chainValue === undefined ? {} : { chain: chainValue }),
      ...(effortValue === undefined ? {} : { reasoningEffort: effortValue }),
      ...(ceilingValue === undefined ? {} : { maxTotalTokens: ceilingValue }),
    },
  }
}

function badRequest(message: string): ToolFailure {
  return { ok: false, error: { code: 'gateway/bad-request', message } }
}

/**
 * Validate the raw `answers[]` tool argument into selections.
 * @param raw - array of `{id, selected, custom?}` entries.
 * @returns the selections, or the reason the argument is malformed.
 */
function parseQuestionSelections(raw: readonly unknown[]): { readonly ok: true; readonly selections: readonly QuestionSelection[] } | { readonly ok: false; readonly message: string } {
  if (raw.length === 0) return { ok: false, message: 'answers[] is empty; name at least one question id with its selected labels' }
  const selections: QuestionSelection[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return { ok: false, message: 'every answers[] entry must be an object {id, selected[]}' }
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || item.id === '') return { ok: false, message: 'every answers[] entry needs a string question id' }
    if (!Array.isArray(item.selected) || !item.selected.every(label => typeof label === 'string')) {
      return { ok: false, message: `answers[] entry ${JSON.stringify(item.id)} needs selected[] as an array of option labels` }
    }
    if (item.custom !== undefined && typeof item.custom !== 'string') {
      return { ok: false, message: `answers[] entry ${JSON.stringify(item.id)} has a non-string custom value` }
    }
    selections.push({
      id: item.id,
      selected: [...item.selected] as string[],
      ...(typeof item.custom === 'string' ? { custom: item.custom } : {}),
    })
  }
  return { ok: true, selections }
}

function requireAlias(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new PeerBridgeError('gateway/bad-request', 'alias must be a non-empty string', '')
  }
  return value
}

/**
 * Hop count to stamp on an outbound prompt. A call made while serving an
 * inbound peer turn forwards that turn's hop count plus one, so a host's
 * configured `runawayCeiling` counts real agent-to-agent hops; a locally
 * initiated call starts at zero.
 */
/**
 * Hand one remote-work notice to the calling Agent like any other background
 * result: a running turn reads it at its next step, an idle Agent is woken. It
 * is not typed input, so it never takes a place in the owner's message queue.
 */
export function placePeerNotice(agent: Agent, text: string): void {
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'enpoi-peer-notice', form: 'notice', summary: text.split('\n', 1)[0] ?? text },
  })
  if (agent.status === 'idle') agent.followup(message)
  else agent.steer(message)
}

/**
 * Deliver one completed background dispatch back into the calling session as a
 * notification message, mirroring a subagent settlement. A missing caller or
 * a throwing send leaves the record for `peer_result` to serve.
 */
/** Why a settled dispatch failed; undefined when the remote turn did not fail. */
function dispatchFailure(settlement: unknown, result: unknown): string | undefined {
  if (settlement !== 'failed') return undefined
  const detail = classifyPeerSettlement(result)
  return `error [${detail.code ?? 'failed'}]: ${detail.message ?? detail.summary}`
}

function deliverDispatchNotice(record: DispatchRecord, onChanged?: () => void): void {
  const agent = record.caller
  if (agent === undefined || record.notified) return
  const shaped = record.result === undefined ? {} : narrow(record.result)
  const answer = typeof shaped.answer === 'string' ? shaped.answer : ''
  const heading = `[peer_dispatch ${record.handle}] ${record.status === 'unknown' ? 'outcome unknown' : `remote turn ${record.status}`}`
    + `${record.settlement === undefined ? '' : ` (${record.settlement})`} on ${record.alias}`
    + `${record.sessionId === undefined ? '' : ` session ${record.sessionId}`}`
  const detail = record.status === 'unknown'
    ? record.error?.message ?? 'the connection was lost'
    : record.status === 'failed'
    ? `error [${record.error?.code ?? record.settlement ?? 'unknown'}]: ${record.error?.message ?? 'the dispatch did not produce a completion'}`
    : [answer, dispatchFailure(record.settlement, record.result)].filter(Boolean).join('\n') || 'no assistant text was returned'
  try {
    placePeerNotice(agent, `${heading}\n${detail}`)
    record.notified = true
    onChanged?.()
  } catch {
    // The caller may be gone; the durable handle still serves peer_result.
  }
}

function outboundHopCountOf(agent: Agent): number {
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- settlement-style read of the live log tail.
    const events = agent.session.snapshotEvents()
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!
      if (event.type !== 'user/message') continue
      const source = (event.data as { readonly source?: { readonly kind?: unknown; readonly participant?: unknown } }).source
      if (source?.kind !== 'user') continue
      const participant = source.participant as { readonly kind?: unknown; readonly hopCount?: unknown } | undefined
      if (participant?.kind !== 'peer') return 0
      return typeof participant.hopCount === 'number' && Number.isSafeInteger(participant.hopCount) && participant.hopCount >= 0
        ? participant.hopCount + 1
        : 1
    }
  } catch {
    // A session without a readable log hosts a local call; hop accounting starts at zero.
  }
  return 0
}

/** Read a stick's own exec mode through its handshake, best effort. */
async function stickExecMode(client: PeerClient): Promise<string | undefined> {
  try {
    const handshake = await client.callNamespace<{ mode?: unknown }>('peer.exec', 'handshake', {})
    return typeof handshake.mode === 'string' ? handshake.mode : undefined
  } catch {
    return undefined
  }
}

/** Explain a stick settings failure without guessing: offline, mode refusal, or too old. */
async function stickSettingsFailure(error: unknown, pairing: DialablePairing, endpoint: string, client: PeerClient): Promise<ToolFailure> {
  if (!isStickPairing(pairing) || !(error instanceof PeerBridgeError)) return failureFrom(error, endpoint)
  if (error.code === 'peer/target-unreachable') {
    return {
      ok: false,
      error: {
        code: 'peer/target-unreachable',
        message: 'the USB stick is offline or not reachable; start it and try again',
        endpoint,
        hint: 'Start the stick, then retry.',
      },
    }
  }
  if (error.code === 'peer/device-too-old') {
    return {
      ok: false,
      error: {
        code: 'peer/device-too-old',
        message: 'this USB stick needs an update to allow settings control (update the stick)',
        endpoint,
        hint: 'Update the stick from the server, then start it again.',
      },
    }
  }
  if (error.code === 'peer/forbidden') {
    const reason = typeof error.details.reason === 'string' ? error.details.reason : undefined
    if (reason === 'stick-relay-endpoint') {
      const mode = await stickExecMode(client)
      if (mode === 'ask' || mode === 'off') {
        return {
          ok: false,
          error: {
            code: 'peer/forbidden',
            message: `the USB stick is on ${mode === 'ask' ? 'Ask' : 'Off'}; settings can be changed only while the stick is on Allow. Change the mode on the stick, then retry`,
            endpoint,
            hint: 'Change the stick mode to Allow on the stick itself.',
          },
        }
      }
      return {
        ok: false,
        error: {
          code: 'peer/device-too-old',
          message: 'this USB stick needs an update to allow settings control (update the stick)',
          endpoint,
          hint: 'Update the stick from the server, then start it again.',
        },
      }
    }
    if (reason === 'settings-refused') {
      return {
        ok: false,
        error: {
          code: 'peer/forbidden',
          message: 'the USB stick refused settings control for this pairing; check the stick mode or update the stick',
          endpoint,
          hint: 'Change the stick mode to Allow on the stick, or update the stick.',
        },
      }
    }
  }
  return failureFrom(error, endpoint)
}

function failureFrom(error: unknown, endpoint: string): ToolFailure {
  if (error instanceof PeerBridgeError) {
    const reason = error.details.reason
    const safeMessage = error.code === 'peer/conflict' && reason === 'request-id-reuse'
      ? 'This request ID already belongs to a different payload. Reuse the original payload, or use a new ID for new work.'
      : error.code === 'peer/unavailable' && typeof reason === 'string' && reason.startsWith('receipt-')
        ? reason === 'receipt-write-failed' ? 'The host could not persist the input receipt.' : 'The host receipt store could not confirm this request.'
        : error.message
    const offline = error.code === 'peer/target-unreachable'
    const lastSeen = lastSeenByEndpoint.get(error.endpoint)
    const guidance = offline
      ? undefined
      : hintFor(error.code, typeof reason === 'string' ? reason : undefined, error.details).hint
    return {
      ok: false,
      error: {
        code: offline ? 'device_offline' : error.code,
        message: offline
          ? `REMOTE TARGET UNREACHABLE: ${error.endpoint}`
          : safeMessage,
        endpoint: error.endpoint,
        ...(offline
          ? {
              reason: 'peer/target-unreachable',
              hint: 'the peer device did not answer; the caller owns backoff',
              ...(lastSeen === undefined ? {} : { lastSeen }),
            }
          : guidance === undefined ? {} : { hint: guidance }),
      },
    }
  }
  const code = (error as { code?: unknown } | undefined)?.code
  return {
    ok: false,
    error: {
      code: typeof code === 'string' ? code : 'gateway/internal',
      message: errorText(error),
      endpoint,
    },
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

/** Unref'd abortable delay used by the paused-ask watcher. */
function sleepUnref(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    timer.unref?.()
    const onAbort = (): void => { clearTimeout(timer); cleanup(); resolve() }
    const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Useful hint for a side-chat error code. */
function sideChatHint(code: string): string {
  switch (code) {
    case 'side-chat/no-free-model': return 'no free model is available for the side chat; choose a provider/model or try again later'
    case 'side-chat/busy': return 'the side chat is busy; retry or use another thread'
    case 'side-chat/timeout': return 'the side chat timed out; retry the question'
    case 'side-chat/session-not-found': return 'the target session was not found; check the session id'
    case 'side-chat/thread-not-found': return 'the side-chat thread was not found; omit threadId to start a new thread'
    case 'side-chat/stopped': return 'the side chat was stopped'
    case 'side-chat/limit': return 'the side chat reached its limit; start a new thread or shorten the question'
    case 'side-chat/invalid-route': return 'the requested provider/model/effort is not valid for the side chat'
    case 'side-chat/failed': return 'the side chat failed; retry or choose another model'
    default: return 'the side chat could not answer; retry or use peer_read for the bounded transcript'
  }
}

/** Validate an existing-session route before any cancel or prompt. */
function existingRouteError(route: { readonly provider?: string; readonly model?: string; readonly chain?: string; readonly reasoningEffort?: string }): string | undefined {
  if ((route.provider === undefined) !== (route.model === undefined)) return 'provider and model must be provided together'
  if (route.provider === undefined && route.chain === undefined) return 'a route needs provider+model or a chain'
  if (route.reasoningEffort !== undefined && route.provider === undefined && route.chain === undefined) return 'a reasoning effort needs a route or a chain'
  return undefined
}

/** Read errors that must surface at once instead of being retried as transient. */
function isFatalReadError(error: unknown): boolean {
  if (!(error instanceof PeerBridgeError)) return false
  return error.code === 'peer/forbidden'
    || error.code === 'peer/not-found'
    || error.code === 'peer/not-paired'
    || error.code === 'gateway/unauthorized'
    || error.code === 'gateway/forbidden'
    || error.code === 'gateway/not-found'
    || error.code === 'gateway/bad-request'
}

/** Wait, bounded, until a cancelled session reports idle with no live descendants. */
async function waitForIdle(
  client: PeerClient,
  target: ReturnType<typeof targetOf>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal.aborted) return false
    try {
      const value = narrow(await client.state(target))
      const state = narrow(value.state)
      if (state.latch === 'idle' && (typeof state.activeDescendants !== 'number' || state.activeDescendants === 0)) return true
    } catch (error) {
      if (isFatalReadError(error)) throw error
      // A transient read failure is retried until the deadline.
    }
    if (Date.now() >= deadline) return false
    await delay(Math.min(REPLACE_IDLE_POLL_MS, Math.max(1, deadline - Date.now())), signal)
  }
}

/** Wait, bounded, until the turn that was active at cancel has ended. */
async function waitForTurnEnd(
  client: PeerClient,
  target: ReturnType<typeof targetOf>,
  baselineTurn: number | undefined,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal.aborted) return false
    try {
      const value = narrow(await client.state(target))
      const state = narrow(value.state)
      const last = narrow(state.lastTurnEnd)
      const turn = typeof last.turn === 'number' ? last.turn : undefined
      if (baselineTurn === undefined) {
        if (turn !== undefined) return true
      } else if (turn !== undefined && turn > baselineTurn) {
        return true
      }
      if (state.latch === 'idle') return true
    } catch (error) {
      if (isFatalReadError(error)) throw error
    }
    if (Date.now() >= deadline) return false
    await delay(Math.min(REPLACE_IDLE_POLL_MS, Math.max(1, deadline - Date.now())), signal)
  }
}

/** Wait, bounded, until no live descendants remain. */
async function waitForDescendantsStopped(
  client: PeerClient,
  target: ReturnType<typeof targetOf>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal.aborted) return false
    try {
      const value = narrow(await client.state(target))
      const state = narrow(value.state)
      if (typeof state.activeDescendants !== 'number' || state.activeDescendants === 0) return true
    } catch (error) {
      if (isFatalReadError(error)) throw error
    }
    if (Date.now() >= deadline) return false
    await delay(Math.min(REPLACE_IDLE_POLL_MS, Math.max(1, deadline - Date.now())), signal)
  }
}

/** Abortable delay used by the follow's reachability watchdog. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function failureSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      code: { type: 'string' },
      message: { type: 'string' },
      endpoint: { type: 'string' },
      hint: { type: 'string' },
      reason: { type: 'string' },
      lastSeen: { type: 'string' },
    },
    required: ['code', 'message'],
  }
}

/** The declared part of a recorded answer; a newer host may send more fields. */
function answeredByPayload(value: unknown): Record<string, unknown> {
  const record = narrow(value)
  const actor = narrow(record.actor)
  const texts = (source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
    Object.fromEntries(keys.flatMap(key => typeof source[key] === 'string' ? [[key, source[key]]] : []))
  const who = texts(actor, ['kind', 'name', 'device'])
  return {
    ...texts(record, ['requestId', 'payloadHash']),
    ...(typeof record.userConfirmed === 'boolean' ? { userConfirmed: record.userConfirmed } : {}),
    ...(Object.keys(who).length === 0 ? {} : { actor: who }),
  }
}

/** Schema of one pending ask as `peer_asks` and a waiting_approval `peer_ask` result report it. */
function askItemSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      askId: { type: 'string' },
      kind: { type: 'string' },
      toolName: { type: 'string' },
      reason: { type: 'string' },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            question: { type: 'string' },
            multiSelect: { type: 'boolean' },
            options: { type: 'array', items: { type: 'string' } },
          },
          required: ['id', 'question', 'options'],
        },
      },
      since: { type: 'number' },
      state: { type: 'string' },
      settlementReason: { type: 'string' },
      answeredBy: { type: 'object', additionalProperties: false, properties: {
        requestId: { type: 'string' },
        payloadHash: { type: 'string' },
        userConfirmed: { type: 'boolean' },
        actor: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string' }, name: { type: 'string' }, device: { type: 'string' } } },
      } },
    },
    required: ['askId', 'kind', 'since'],
  }
}

/** One pending ask as a structured tool-output row. */
function askPayload(ask: PeerPendingAsk): Record<string, unknown> {
  return {
    askId: ask.askId,
    kind: ask.kind,
    toolName: ask.kind === 'approval' ? ask.toolName ?? '' : '',
    reason: ask.kind === 'approval' ? ask.reason ?? '' : '',
    questions: ask.kind === 'question'
      ? (ask.questions ?? []).map(question => ({
        id: question.id,
        question: question.question,
        multiSelect: question.multiSelect === true,
        options: (question.options ?? []).map(option => option.label),
      }))
      : [],
    since: ask.since,
  }
}

function askLines(asks: Map<string, AskBridgeRecord>): string[] {
  return [...asks.values()].map(record => {
    const parts = [record.summary]
    if (record.decision !== undefined) parts.push(`decision=${record.decision}`)
    if (record.selected !== undefined && record.selected.length > 0) parts.push(`selected=${record.selected.join(',')}`)
    if (record.relay !== undefined) parts.push(`relay=${record.relay}`)
    if (record.answerRequestId !== undefined) parts.push(`answer requestId=${record.answerRequestId}`)
    if (record.note !== undefined && record.note !== '') parts.push(record.note)
    return parts.join(' — ')
  })
}

// ── Rendering ────────────────────────────────────────────────────────────────

function renderStatus(value: unknown): string {
  const record = narrow(value)
  if (record.ok !== true) {
    const error = narrow(record.error)
    return `peer_status failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}${error.endpoint === undefined ? '' : ` (${String(error.endpoint)})`}`
  }
  if (Array.isArray(record.devices)) {
    const rows = record.devices as Record<string, unknown>[]
    if (rows.length === 0) return `no devices on ${String(record.device ?? 'this host')}`
    return [
      `devices on ${String(record.device ?? 'this host')}:`,
      ...rows.map((row) => {
        const workspaces = Array.isArray(row.workspaces) ? row.workspaces as unknown[] : []
        const error = row.error === undefined ? undefined : narrow(row.error)
        return `• ${String(row.id)} (${String(row.name)}) [${row.online === true ? 'online' : 'offline'}${row.local === true ? ', local' : ''}]`
          + `${workspaces.length === 0 ? '' : ` workspaces: ${workspaces.join(', ')}`}`
          + `${typeof row.lastSeen === 'string' ? ` lastSeen=${row.lastSeen}` : ''}`
          + `${error === undefined ? '' : ` — [${String(error.code ?? 'unknown')}] ${String(error.message ?? '')}`}`
      }),
    ].join('\n')
  }
  const host = narrow(record.host)
  const pendingAsks = Array.isArray(record.pendingAsks) ? record.pendingAsks as unknown[] : []
  return [
    `peer ${String(record.alias)} → ${String(host.device ?? '')} @ ${String(record.endpoint)}${host.instanceId === undefined ? '' : ` (instance ${String(host.instanceId)})`}`,
    `session ${String(record.sessionId)} (${String(record.exposure)}) bound=${String(record.bound)}`,
    `latch ${String(record.latch)} (${String(record.latchSource)}), descendants ${String(record.activeDescendants)}, model ${String(record.model)}`,
    ...(record.stopIntent === undefined ? [] : [stopIntentText(record.stopIntent)]),
    pendingAsks.length === 0 ? 'no pending asks' : `pending: ${pendingAsks.join('; ')}`,
    ...(typeof record.status === 'string' ? [`status ${record.status}`] : []),
    ...(typeof record.lastAssistantText === 'string' && record.lastAssistantText !== '' ? [`last assistant: ${record.lastAssistantText}`] : []),
    ...(record.pendingQuestion === undefined ? [] : [`pending question: ${JSON.stringify(record.pendingQuestion)}`]),
    ...(record.identity === undefined ? [] : [`identity ${renderIdentityLine(record.identity)}`]),
    ...(record.snapshot === undefined ? [] : [renderSnapshotLine(record.snapshot)]),
  ].join('\n')
}

function renderIdentityLine(value: unknown): string {
  const identity = narrow(value)
  const target = `${String(identity.targetAlias ?? '')} (${String(identity.targetDevice ?? '')})${identity.targetIsSelf === true ? ' [this worker host]' : ''}`
  return `worker=${String(identity.workerHost ?? '')} → target=${target}; hub/operator owned by hub`
}

function renderSnapshotLine(value: unknown): string {
  const snapshot = narrow(value)
  const stable = narrow(snapshot.stable)
  const dynamic = narrow(snapshot.dynamic)
  const gpu = narrow(stable.gpu)
  const freshness = narrow(snapshot.freshness)
  const unknown = Array.isArray(freshness.unknown) ? freshness.unknown as unknown[] : []
  const os = [stable.os, stable.arch].filter(part => typeof part === 'string' && part !== '').join('/') || 'unknown'
  const gpuLabel = gpu.availability === 'present'
    ? `present${typeof gpu.name === 'string' ? ` (${gpu.name})` : ''}${gpu.vramBytes === undefined ? '' : ` ${Math.round((gpu.vramBytes as number) / (1024 * 1024))}MiB`}`
    : String(gpu.availability ?? 'unknown')
  return `snapshot ${os} cpu=${String(stable.cpuCount ?? 'unknown')} mem=${String(stable.memoryBytes ?? 'unknown')} gpu=${gpuLabel} online=${String(dynamic.online === true)} observedAt=${String(freshness.observedAt ?? dynamic.observedAt ?? '')}${unknown.length === 0 ? '' : ` unknown=${unknown.join(',')}`}`
}

function stopIntentSchema(): Record<string, unknown> {
  const keys: Readonly<Record<keyof PeerStopIntent, 'number' | 'boolean' | 'string'>> = {
    requestedAt: 'number', keepInbox: 'boolean', turnState: 'string', activeDescendants: 'number', descendantsExact: 'boolean',
    inFlightTools: 'number', quiescence: 'string',
  }
  return { type: 'object', additionalProperties: false, properties: Object.fromEntries(Object.entries(keys).map(([key, type]) => [key, { type }])) }
}

function stopIntentText(value: unknown): string {
  const stop = narrow(value)
  const tools = stop.inFlightTools === undefined ? '' : `, in-flight tools ${String(stop.inFlightTools)}`
  return `Stop ${stop.requestedAt === undefined ? 'not recorded' : 'requested'}; inbox kept; turn ${String(stop.turnState)}, descendants ${String(stop.activeDescendants)} (exact=${String(stop.descendantsExact)})${tools}; quiescence ${stop.quiescence === 'observed' ? 'observed, not proof of teardown' : 'unknown'}.`
}

function renderSessions(value: unknown): string {
  const record = narrow(value)
  const sessions = Array.isArray(record.sessions) ? record.sessions as Record<string, unknown>[] : []
  if (record.ok !== true && sessions.length === 0) {
    const error = narrow(record.error)
    return `peer_sessions failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}`
  }
  if (sessions.length === 0) return `no sessions on ${String(record.device ?? '')}${record.access === undefined ? '' : ` (access ${String(record.access)})`}`
  const header = record.access === undefined
    ? `device ${String(record.device ?? '')} · ${String(sessions.length)} pairing(s)`
    : `device ${String(record.device ?? '')} · ${String(sessions.length)} session row(s) · access ${String(record.access)}`
  return [
    header,
    ...sessions.map((session) => {
      const error = session.error === undefined ? undefined : narrow(session.error)
      if (error !== undefined) {
        return `• ${String(session.alias)} → ${String(session.peer)} @ ${String(session.endpoint)} · unreachable [${String(error.code ?? 'unknown')}] ${String(error.message ?? '')}`
      }
      const discovered = typeof session.title === 'string' || typeof session.model === 'string'
        || typeof session.cwd === 'string' || typeof session.agentPreset === 'string'
        || (Array.isArray(session.participants) && session.participants.length > 0)
      if (!discovered) {
        const state = `${session.remoteSessionId === '' ? 'not bound' : `session ${String(session.remoteSessionId)}`}`
          + ` (${String(session.exposure ?? '')}) bound=${String(session.bound === true)} latch=${String(session.latch ?? 'unknown')}`
          + `${session.summary === '' ? '' : ` — ${String(session.summary)}`}`
        return `• ${String(session.alias)} → ${String(session.peer)} @ ${String(session.endpoint)} · ${state}`
      }
      const id = String(session.sessionId || session.remoteSessionId || '')
      const title = typeof session.title === 'string' && session.title !== '' ? ` ${JSON.stringify(session.title)}` : ''
      const model = typeof session.model === 'string' && session.model !== '' ? ` model=${session.model}` : ''
      const cwd = typeof session.cwd === 'string' && session.cwd !== '' ? ` cwd=${session.cwd}` : ''
      const preset = typeof session.agentPreset === 'string' && session.agentPreset !== '' ? ` preset=${session.agentPreset}` : ''
      const parts = Array.isArray(session.participants) && session.participants.length > 0
        ? ` people=${(session.participants as unknown[]).join(',')}`
        : ''
      return `• ${String(session.alias)} → ${String(session.peer)} · ${id === '' ? 'no session' : id}${title}${preset}${model}${cwd}`
        + ` [${session.running === true ? 'running' : String(session.latch ?? 'idle')}${session.bound === true ? ', bound' : ''}${session.shared === true ? ', shared' : ''}${session.archived === true ? ', archived' : ''}]`
        + `${parts}${typeof session.summary === 'string' && session.summary !== '' ? ` — ${session.summary}` : ''}`
    }),
  ].join('\n')
}

/** One route's capability facts as a compact human line. */
function routeFacts(model: Record<string, unknown>): string {
  const known = (value: unknown): string => value === true ? 'yes' : value === 'unknown' ? 'unknown' : 'no'
  const facts = [
    `tools=${known(model.tools)}`,
    `vision=${known(model.vision)}`,
    `free=${known(model.zeroPrice)}`,
    `gated=${known(model.gated)}`,
    `trains=${String(model.trainsOnData ?? 'unknown')}`,
  ]
  if (typeof model.contextWindow === 'number') facts.push(`context=${String(model.contextWindow)}`)
  const efforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts as string[] : []
  if (efforts.length > 0) facts.push(`efforts=${efforts.join(',')}`)
  return facts.join(', ')
}

/** Render one string list, or a dash when empty. */
function listOrNone(value: unknown): string {
  const items = Array.isArray(value) ? value.map(item => String(item)) : []
  return items.length === 0 ? 'none' : items.join(', ')
}

function renderModels(value: unknown): string {
  const record = narrow(value)
  if (record.ok !== true) {
    const error = narrow(record.error)
    return `peer_models failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}`
  }
  const chains = Array.isArray(record.chains) ? record.chains as Record<string, unknown>[] : []
  const models = Array.isArray(record.models) ? record.models as Record<string, unknown>[] : []
  const lines = [`peer ${String(record.alias)} — ${String(models.length)} route(s), ${String(chains.length)} chain(s)`]
  for (const chain of chains) {
    const members = Array.isArray(chain.members) ? chain.members as Record<string, unknown>[] : []
    const rendered = members.map(member => {
      const until = member.state === 'cooldown' && typeof member.cooldownUntil === 'number'
        ? ` until ${new Date(member.cooldownUntil).toISOString()}`
        : ''
      return `${String(member.provider)}/${String(member.model)} ${String(member.state)}${until}`
    })
    lines.push(`chain ${String(chain.id)}${chain.dynamic === true ? ' (dynamic)' : ''}: ${rendered.join('; ')}`)
  }
  if (models.length === 0 && chains.length === 0) lines.push('no route is selectable on this peer')
  for (const model of models) lines.push(`• ${String(model.provider)}/${String(model.model)} — ${routeFacts(model)}`)
  const selectable = narrow(record.selectable)
  lines.push([
    `selectable: chains ${listOrNone(selectable.chains)}`,
    `models ${listOrNone(selectable.models)}`,
    `switching ${String(selectable.allowSwitch ?? 'never')}`,
    selectable.requireZeroPrice === true ? 'free routes only' : '',
    selectable.requireNoTraining === true ? 'no-training routes only' : '',
    selectable.requireTools === true ? 'tool-calling routes only' : '',
  ].filter(part => part !== '').join(', '))
  if (typeof record.nextCursor === 'string') {
    lines.push(`more routes available — call again with cursor ${JSON.stringify(record.nextCursor)}`)
  }
  return lines.join('\n')
}

function renderSwitch(value: unknown): string {
  const record = narrow(value)
  if (record.ok !== true) {
    const error = narrow(record.error)
    return `peer_switch_model failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}`
  }
  const selection = narrow(record.selection)
  const details = [
    selection.chain === undefined ? undefined : `chain ${String(selection.chain)}`,
    selection.reasoningEffort === undefined ? undefined : `effort ${String(selection.reasoningEffort)}`,
  ].filter((part): part is string => part !== undefined)
  const lines = [`switched ${String(record.alias)} to ${String(selection.provider)}/${String(selection.model)}${details.length === 0 ? '' : ` (${details.join(', ')})`}`]
  const previous = record.previous === undefined ? undefined : narrow(record.previous)
  if (previous !== undefined) {
    lines.push(`previous route ${String(previous.provider)}/${String(previous.model)}${previous.chain === undefined ? '' : ` (chain ${String(previous.chain)})`}`)
  }
  if (record.replayed === true) lines.push('this exact switch was already applied; the session is unchanged')
  else if (typeof record.note === 'string' && record.note !== '') lines.push(record.note)
  return lines.join('\n')
}

function renderRead(value: unknown): string {
  const record = narrow(value)
  if (record.ok !== true) {
    const error = narrow(record.error)
    return `peer_read failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}`
  }
  const messages = Array.isArray(record.messages) ? record.messages as Record<string, unknown>[] : []
  const runningTools = Array.isArray(record.runningTools) ? record.runningTools as Record<string, unknown>[] : []
  const subagents = Array.isArray(record.subagents) ? record.subagents as Record<string, unknown>[] : []
  const lines = [
    `peer_read ${String(record.alias)} session ${String(record.sessionId)} — status ${String(record.status)} (latch ${String(record.latch)})`,
    ...(typeof record.currentStep === 'string' && record.currentStep !== '' ? [`current step: ${record.currentStep}`] : []),
    ...(runningTools.length === 0 ? [] : [`running tools: ${runningTools.map(tool => `${String(tool.name)}${typeof tool.argumentPreview === 'string' ? `(${tool.argumentPreview})` : ''}`).join(', ')}`]),
    ...(subagents.length === 0 ? [] : [`sub-agents: ${subagents.map(child => `${String(child.sessionId)} [${String(child.state)}]${typeof child.latestOutput === 'string' && child.latestOutput !== '' ? ` — ${child.latestOutput}` : ''}`).join('; ')}`]),
    ...(typeof record.lastAssistantText === 'string' && record.lastAssistantText !== ''
      ? [`last assistant: ${record.lastAssistantText}`]
      : []),
    ...(record.pendingQuestion === undefined ? [] : [`pending question: ${JSON.stringify(record.pendingQuestion)}`]),
    ...(record.hasMore === true ? [`(older messages exist before this tail${typeof record.nextCursor === 'string' ? `; page with before=${record.nextCursor}` : ''})`] : []),
    ...(typeof record.note === 'string' && record.note !== '' ? [record.note] : []),
  ]
  for (const message of messages) {
    lines.push(`• ${String(message.role)}${message.turn === undefined ? '' : ` (turn ${String(message.turn)})`}: ${String(message.text)}${message.truncated === true ? ' …' : ''}`)
  }
  if (messages.length === 0) lines.push('no user/assistant messages in the window')
  return lines.join('\n')
}

function renderAsk(value: unknown): string {
  const record = narrow(value)
  if (record.disposition !== undefined && (record.error !== undefined || record.disposition === 'cancelled_before_dispatch')) {
    const outcome = record.terminalState === undefined ? '' : ` (${String(record.terminalState)})`
    const create = record.createRequestId === undefined ? '' : `; create requestId ${String(record.createRequestId)}`
    const error = narrow(record.error)
    const detail = typeof error.message === 'string' ? ` ${error.message}` : ''
    return `Remote input disposition: ${String(record.disposition)}${outcome} — requestId ${String(record.requestId)}${create}.${detail} No automatic resend.`
  }
  // Only a structured failure carries `error`; settled non-completed results
  // (terminal cancelled/aborted/error) and superseded turns carry `terminal`
  // instead and must render their reason below, never as an empty failure.
  if (record.error !== undefined && record.ok !== true && record.pending !== true) {
    const error = narrow(record.error)
    if (error.code === 'peer/target-unreachable') {
      // `failureFrom` already prefixes the message; never double it here.
      const message = String(error.message ?? '')
      return message.startsWith('REMOTE TARGET UNREACHABLE')
        ? message
        : `REMOTE TARGET UNREACHABLE: ${message}`
    }
    return `peer_ask failed [${String(error.code ?? 'unknown')}]: ${String(error.message ?? '')}`
  }
  const lines: string[] = []
  if (record.status === 'waiting_approval') {
    const pendingAsks = Array.isArray(record.pendingAsks) ? record.pendingAsks as Record<string, unknown>[] : []
    lines.push(`REMOTE TURN WAITING FOR APPROVAL on ${String(record.alias)} (session ${String(record.sessionId)}).`)
    lines.push(renderAsks({ ok: true, alias: record.alias, latch: record.latch, asks: pendingAsks }))
    lines.push(`decide with peer_asks/peer_answer, then call peer_ask again with resume: ${JSON.stringify(String(record.requestId))} to follow the same turn to completion.`)
    if (Array.isArray(record.asks) && record.asks.length > 0) lines.push(`asks: ${(record.asks as string[]).join('; ')}`)
    return lines.join('\n')
  }
  if (record.status === 'host_unreachable') {
    lines.push(`REMOTE TARGET WENT SILENT (unreachable) mid-turn on ${String(record.alias)} (session ${String(record.sessionId)}, latch ${String(record.latch ?? 'unknown')}, cursor ${String(record.cursor ?? 0)}).`)
    lines.push(`It may be asleep; the remote turn was NOT cancelled and may resume if the host wakes — call peer_ask again with resume: ${JSON.stringify(String(record.requestId))} to re-follow.`)
    if (typeof record.answer === 'string' && record.answer !== '') lines.push(record.answer)
    if (Array.isArray(record.asks) && record.asks.length > 0) lines.push(`asks: ${(record.asks as string[]).join('; ')}`)
    return lines.join('\n')
  }
  if (record.pending === true) {
    lines.push(`REMOTE TURN STILL RUNNING on ${String(record.alias)} (${String(record.note ?? '')}).`)
    if (Array.isArray(record.asks) && record.asks.length > 0) lines.push(`asks: ${(record.asks as string[]).join('; ')}`)
    return lines.join('\n')
  }
  const remoteError = record.remoteError === undefined ? undefined : narrow(record.remoteError)
  if (record.terminal === 'cancelled' || record.terminal === 'aborted') {
    // A cancelled/aborted turn is not an infrastructure failure: report the
    // terminal reason, the session, and any answer text committed before the
    // cancellation instead of an empty `peer_ask failed` line.
    lines.push(`REMOTE TURN ${String(record.terminal).toUpperCase()} on ${String(record.alias)} (session ${String(record.sessionId)}, turn ${String(record.turn)}).`)
    if (remoteError !== undefined) lines.push(`remote error [${String(remoteError.code)}] ${String(remoteError.message)}`)
  } else if (record.terminal !== 'completed') {
    lines.push(`REMOTE TURN FAILED on ${String(record.alias)}: ${String(record.terminal)}${remoteError === undefined ? '' : ` [${String(remoteError.code)}] ${String(remoteError.message)}`}`)
  } else {
    lines.push(`remote answer from ${String(record.alias)} (session ${String(record.sessionId)}):`)
  }
  if (typeof record.answer === 'string' && record.answer !== '') lines.push(record.answer)
  if (Array.isArray(record.asks) && record.asks.length > 0) lines.push(`asks: ${(record.asks as string[]).join('; ')}`)
  if (record.created === true) lines.push('(a new remote session was created for this alias)')
  if (record.superseded === true) lines.push('(a different operator prompted the session after this turn ended; the result above is our own turn)')
  if (typeof record.replaceNote === 'string' && record.replaceNote !== '') lines.push(`(${record.replaceNote})`)
  return lines.join('\n')
}

function renderAsks(value: unknown): string {
  const record = narrow(value)
  if (record.ok !== true) return `peer_asks failed: ${String(narrow(record.error).message ?? '')}`
  const asks = Array.isArray(record.asks) ? record.asks as Record<string, unknown>[] : []
  if (asks.length === 0) return record.instanceId === undefined ? `no pending asks on ${String(record.alias)} (latch ${String(record.latch)})` : `no retained asks on ${String(record.alias)}`
  return [
    `${String(asks.length)} ${record.instanceId === undefined ? 'pending' : 'retained'} ask(s) on ${String(record.alias)}:`,
    ...asks.map(ask => {
      if (ask.state !== undefined && ask.state !== 'pending') return `• ${String(ask.askId)} ${String(ask.kind)}: ${String(ask.state)}${ask.settlementReason === 'host-restarted' ? ' (worker restarted)' : ''} — not answerable`
      if (String(ask.kind) === 'question') {
        const questions = Array.isArray(ask.questions) ? ask.questions as Record<string, unknown>[] : []
        const rendered = questions.map(question => renderQuestion({
          id: String(question.id),
          question: String(question.question),
          options: Array.isArray(question.options) ? (question.options as string[]).map(label => ({ label })) : [],
          multiSelect: question.multiSelect === true,
        })).join('; ')
        return `• ${String(ask.askId)} question ${rendered} — answer with peer_answer answers[]`
      }
      return `• ${String(ask.askId)} ${String(ask.kind)} ${String(ask.toolName ?? '')} ${String(ask.reason ?? '')}`.trim()
    }),
  ].join('\n')
}

/** Try to settle an exec ask through `peer.exec.answer`; undefined when it is not an exec ask. */
async function tryExecAnswer(
  client: PeerClient,
  alias: string,
  askId: string,
  outcome: 'allowed-once' | 'rejected',
  userConfirmed: boolean,
  askCards: LocalAskCards,
): Promise<Record<string, unknown> | undefined> {
  let pending: readonly { readonly askId: string }[] | undefined
  try {
    const value = await client.callNamespace<{ asks?: readonly { readonly askId: string }[] }>('peer.exec', 'pending', {})
    pending = Array.isArray(value.asks) ? value.asks : []
  } catch {
    pending = undefined
  }
  const answerExec = async (): Promise<Record<string, unknown>> => {
    // Ask mode exists to ask a person: the agent that wants to run the command
    // must not approve it on its own judgement. Rejecting stays free.
    if (outcome === 'allowed-once' && !userConfirmed) {
      return {
        ok: false, alias, askId, settled: false,
        error: {
          code: 'peer/forbidden',
          message: 'This device asks a person before running commands or writing files. Ask your user, then call peer_answer again with userConfirmed: true, or wait for an answer on a device.',
        },
      }
    }
    try {
      const value = await client.callNamespace<{ accepted: boolean; askId: string }>('peer.exec', 'answer', { askId, outcome })
      askCards.abort(askId, new Error('answered by calling agent'))
      return {
        ok: value.accepted === true, alias, askId, settled: value.accepted === true,
        confirmation: 'confirmed',
        note: value.accepted === true ? 'exec ask settled; the first answer won' : 'exec ask was already settled',
      }
    } catch (error) {
      return await execAnswerFailure(client, alias, askId, error)
    }
  }
  if (pending !== undefined && pending.some(ask => ask.askId === askId)) return await answerExec()
  // Not in pending: maybe already answered, or a session ask. Check result.
  try {
    const result = await client.callNamespace<{ status: string }>('peer.exec', 'result', { askId })
    if (result.status === 'pending') return await answerExec()
    askCards.abort(askId, new Error('exec ask already settled'))
    return {
      ok: true, alias, askId, settled: true, alreadyAnswered: true,
      note: result.status === 'done'
        ? 'the ask was already answered (by the user on the target device or another surface); call peer_exec/peer_fs_write with resume: askId to fetch the result'
        : 'the ask was already answered and the operation failed; call peer_exec/peer_fs_write with resume: askId to fetch the failure',
    }
  } catch {
    return undefined
  }
}

/** Turn a refused exec answer into a clear "already answered" result when possible. */
async function execAnswerFailure(
  client: PeerClient,
  alias: string,
  askId: string,
  error: unknown,
): Promise<Record<string, unknown>> {
  if (error instanceof PeerBridgeError && (error.code === 'peer/not-found' || error.code === 'peer/conflict' || error.details.reason === 'ask-not-yours')) {
    try {
      const result = await client.callNamespace<{ status: string }>('peer.exec', 'result', { askId })
      if (result.status === 'pending') {
        return { ok: false, alias, askId, settled: false, error: { code: error.code, message: 'the exec ask is still pending; retry the answer' } }
      }
      return {
        ok: true, alias, askId, settled: true, alreadyAnswered: true,
        note: result.status === 'done'
          ? 'the ask was already answered (by the user on the target device or another surface); call peer_exec/peer_fs_write with resume: askId to fetch the result'
          : 'the ask was already answered and the operation failed; call peer_exec/peer_fs_write with resume: askId to fetch the failure',
      }
    } catch {
      return { ok: false, alias, askId, settled: false, error: { code: error.code, message: 'the exec ask is no longer pending and no result is retained' } }
    }
  }
  const failure = failureFrom(error, alias)
  return { ok: false, alias, askId, settled: false, error: failure.error }
}

function renderAnswer(value: unknown): string {
  const record = narrow(value)
  const retry = typeof record.requestId === 'string' ? ` (requestId ${record.requestId})` : ''
  if (record.ok === true) return `${record.settled === true ? 'Answer settled' : 'Answer not confirmed'} for ${String(record.askId)} on ${String(record.alias)} — ${String(record.note ?? '')}${retry}`
  const error = narrow(record.error)
  const detail = typeof record.note === 'string' && record.note !== '' ? record.note : String(error.message ?? '')
  return `peer_answer failed [${String(error.code ?? 'unknown')}] ${String(record.askId ?? '')}: ${detail}${retry}`
}
