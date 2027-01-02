/**
 * Selective sync engine.
 *
 * Per paired device and category the operator chooses `off | send | receive |
 * both` (default `off`). The engine keeps a normalized content hash, a version
 * vector, and the common-ancestor baseline per item in
 * `connections/sync-state.json`, pushes local changes through the paired peer
 * channel, and applies remote changes through `settings.mutate` (fenced, with
 * retry) and the credentials record API — never a raw file write.
 *
 * Merge rules (see `SYNC-INVESTIGATION.md` §4):
 * - equal normalized content converges silently, whatever the raw bytes were;
 * - a first contact adopts the authoritative direction (`receive`) and only
 *   conflicts under `both` when the two portable values genuinely differ;
 * - a conflict after a baseline is a real concurrent edit;
 * - resolve merges *both* vectors and bumps once, so the two sides converge and
 *   a mirror conflict clears;
 * - deletions never auto-apply unless the pair opts in: the receiver records a
 *   pending deletion and asks (Apply / Keep); a non-owned skill is kept+pinned;
 * - a device-local pin blocks both directions and `Keep` pins the item.
 *
 * Keys travel only nested-AEAD sealed with the pair key, inside the already
 * sealed/HTTPS peer channel.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/engine
 */

import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DeviceTransport } from '../device-transport.ts'
import { open, seal, type SealedEnvelope } from '../crypto.ts'
import type { PairStore, PairView } from '../store.ts'
import { SyncStateStore } from './state.ts'
import { deleteSkillTree, discoverSkillLocations, readSkillTrees, writeSkillTree, type SkillRoots, type SkillTreeValue } from './skills.ts'
import { fieldDiff, normalizeValue, type ChainResolver } from './normalize.ts'
import { jsonEqual, mergeLeaves, preserveUnknownLeaves } from './leaves.ts'
import {
  assessCompat,
  decodeFromPeer,
  encodeForPeer,
  localCompatDescriptor,
  negotiateCategory,
  normalizeCompatDescriptor,
  validateCategoryValue,
  type CompatAssessment,
  type SyncCompatDescriptor,
} from './formats.ts'
import {
  defaultModes,
  effectiveFlow,
  mirrorMode,
  SETUP_STRATEGIES,
  SYNC_CATEGORIES,
  type SealedValue,
  type SyncBlockReason,
  type SyncCategoryId,
  type SyncConflict,
  type SyncConflictReason,
  type SyncFlow,
  type SyncJson,
  type SyncLogAction,
  type SyncLogEntry,
  type SyncManifest,
  type SyncManifestCategory,
  type SyncManifestItem,
  type SyncItemMeta,
  type SyncMode,
  type SyncPairState,
  type SyncPairStatus,
  type SyncPendingDeletion,
  type SyncPolicyUpdate,
  type SyncPinRow,
  type SyncPullRequest,
  type SyncPullValue,
  type SyncPushRequest,
  type SyncPushResult,
  type SyncPushValue,
  type SyncQuarantineEntry,
  type SyncResolution,
  type SyncResolveValue,
  type SetupDecision,
  type SetupRun,
  type SetupStrategy,
  type SyncRunPhase,
  type SyncRunReport,
  type SyncRunState,
  type SyncStateDocument,
  type SyncStatusValue,
  type SyncWireItem,
  type VersionVector,
} from './types.ts'
import { compareVectors, hashValue, isSyncId, mergeVectors } from './vector.ts'

/**
 * Converge two first-sync decisions with the same rule conflict resolutions
 * use: the later `decidedAt` wins and the greater device id breaks a tie. Both
 * sides compute the same winner from the same pair, so a simultaneous or
 * opposite choice settles deterministically instead of both running.
 * @param existing - the decision already recorded (may be absent).
 * @param incoming - the decision being compared.
 * @returns the winning decision.
 */
export function combineSetupDecision(existing: SetupDecision | undefined, incoming: SetupDecision): SetupDecision {
  if (existing === undefined) return incoming
  if (existing.decidedBy === incoming.decidedBy && existing.decidedAt === incoming.decidedAt) return incoming
  const incomingWins = incoming.decidedAt !== existing.decidedAt
    ? incoming.decidedAt > existing.decidedAt
    : incoming.decidedBy > existing.decidedBy
  return incomingWins ? incoming : existing
}

/** Parse a setup decision returned by a peer's control reply. */
function readPeerSetupDecision(value: unknown): SetupDecision | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const setup = record.setup
  if (setup === null || typeof setup !== 'object') return undefined
  const decision = setup as Record<string, unknown>
  if (decision.strategy !== 'adopt-theirs' && decision.strategy !== 'send-mine' && decision.strategy !== 'merge') return undefined
  return {
    strategy: decision.strategy,
    source: typeof decision.source === 'string' ? decision.source : null,
    decidedBy: typeof decision.decidedBy === 'string' ? decision.decidedBy : '',
    decidedAt: typeof decision.decidedAt === 'number' ? decision.decidedAt : 0,
    categories: Array.isArray(decision.categories)
      ? decision.categories.filter((entry): entry is SyncCategoryId => typeof entry === 'string')
      : [],
  }
}

/** One path edit accepted by `settings.mutate`. */
export type SyncPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

/** Settings seam the engine uses (matches the Host `settings` service). */
export interface SyncSettings {
  describeNamespace(ns: string): { value: unknown; revision: number } | undefined
  mutate(ns: string, ops: readonly SyncPathOp[], expectedRevision?: number): Promise<void>
}

/** Credentials record seam the engine uses. */
export interface SyncCredentials {
  listRecords(): Promise<readonly { key: string; kind: string }[]>
  readRecord(key: never): Promise<unknown>
  modifyRecord(key: never, mutate: (current: unknown) => Promise<unknown>): Promise<unknown>
  deleteRecord(key: never): Promise<void>
  /**
   * Resolve one credential reference (`apiKeyEnv` / pool `credentialRef`).
   * The source is kept so the engine transfers only values stored in the
   * provider-managed writable layer, never ambient environment secrets.
   */
  resolve?(ref: string): Promise<{ value: string; source?: string } | undefined>
  /** Store one reference in the provider-managed writable layer. */
  set?(ref: string, value: string): Promise<void>
  /** Remove one reference from the provider-managed writable layer. */
  unset?(ref: string): Promise<void>
}

/** Engine dependencies. */
export interface SyncEngineDeps {
  readonly connectionsDir: string
  readonly store: PairStore
  /** Resolved lazily: the settings service may mount after this plugin. */
  readonly settings?: () => SyncSettings | undefined
  /** Resolved lazily: the credentials service may mount after this plugin. */
  readonly credentials?: () => SyncCredentials | undefined
  readonly fetch?: typeof fetch
  /** Test seam: replace the HTTP peer call. */
  readonly invoke?: (pair: PairView, method: string, args: unknown) => Promise<unknown>
  /** Test seam: replace the sealed `/sync-policy` control call. */
  readonly policyControl?: (pair: PairView, update: SyncPolicyUpdate) => Promise<{ ok: boolean; status?: number; code?: string }>
  /** Shared ranked transport; defaults to one over the store. */
  readonly transport?: DeviceTransport
  readonly now?: () => number
  /** Extra log sink (state log always receives the row). */
  readonly log?: (level: SyncLogEntry['level'], message: string) => void
  /** Live run-progress sink (the Host broadcasts this to clients). */
  readonly onProgress?: (run: SyncRunState) => void
  /** Debounce for settings/credential-triggered pushes; default 3000 ms. */
  readonly pushDebounceMs?: number
  /** Periodic pull/push cadence; default 5 minutes. */
  readonly pullIntervalMs?: number
  /** Start periodic pulls immediately; tests disable it. */
  readonly autoStart?: boolean
  /** Overall deadline for one pair's run; default 2 minutes. */
  readonly runDeadlineMs?: number
  /**
   * Two edits of the same item count as "simultaneous" when their user-edit
   * stamps are within this many milliseconds. Default 60 s.
   */
  readonly simultaneousEditWindowMs?: number
  /** Roots scanned for the skills category; defaults to `$DSH_HOME/skills` when omitted. */
  readonly skills?: SkillRoots
  /** Receiver root for an applied skill tree; defaults to `$DSH_HOME/skills`. */
  readonly skillsRoot?: string
  /** Plugin/bundle manifest seam; a receiver installs asynchronously through it. */
  readonly bundles?: () => SyncBundles | undefined
  /** Test seam: command existence lookup for device-local MCP servers. */
  readonly commandExists?: (command: string) => boolean
  /**
   * Called after one or more provider routes land through `applyValue`.
   *
   * The receiver's provider runtime (llm-pi-ai registration and the
   * enpoi-provider-sync catalog pass) otherwise waits for its next periodic
   * tick. A sync apply is exactly the moment a route needs to be registered
   * and its models fetched, so the Host wires this to those refresh entry
   * points. It must fail open: a refresh problem never fails the sync apply.
   */
  readonly onProvidersApplied?: (providers: readonly string[]) => void
}

/** Stable bundle facts the plugin-manager service exposes. */
export interface SyncBundle {
  readonly name: string
  readonly version?: string
  readonly source?: string
  readonly enabled: boolean
  readonly installed: boolean
}

/** The plugin-manager slice the plugins category uses. */
export interface SyncBundles {
  listBundles(): Promise<readonly SyncBundle[]>
  installBundle(spec: string, options?: { readonly enabled?: boolean }): Promise<unknown>
  setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
}

const PROVIDER_NS = 'llm-pi-ai'
const ORCH_NS = 'enpoi-orchestration'
const WEB_NS = 'web'
const DEFAULT_MODEL_NS = 'agent-default-model'
const PRESET_NS = 'agent-presets'
const KEY_SCOPE = 'llm-pi-ai'
const KEY_AAD = 'enpoi-sync-key:v1'
/**
 * Categories merged per leaf against the common-ancestor value. `settings` is
 * the operator's shared preference document: an edit to one leaf on one device
 * must never be reverted by another device's untouched copy of a *different*
 * leaf. Other categories keep their item-level adapters.
 *
 * The context budget curve (`parameters.context.budget`) is deliberately part
 * of this document, not device-local: the owner wants identical settings across
 * devices, and a correct per-leaf merge (real edit time, then device id) lets
 * the latest curve win without a stale peer reverting it. The W69 device-local
 * special-case was removed once this general rule covered the incident.
 */
const LEAF_MERGE_CATEGORIES: ReadonlySet<SyncCategoryId> = new Set(['settings'])
/** User-facing namespaces the settings category mirrors; device/config surfaces are excluded. */
export const GENERAL_SETTINGS_NAMESPACES = [
  'ui-settings-general', 'ui-settings-models', 'ui-theme', 'skin-background', 'skin-wallpaper',
  'dsh-better-sidebar', 'task-board',
] as const
/**
 * Exact settings fields that describe this device and never travel, with a
 * per-namespace extension list. Matching is by exact key (never substring) so a
 * user preference such as `showHost` or `pathStyle` is not mistaken for a
 * device field and silently dropped.
 */
const DEVICE_FIELDS: ReadonlySet<string> = new Set([
  'listener', 'listeners', 'remote', 'path', 'paths', 'terminal', 'tui',
  'device', 'devices', 'deviceId', 'workspace', 'workspaces', 'cwd', 'cwdRoot',
  'port', 'host', 'hostname', 'baseUrl', 'bind',
])
const NAMESPACE_DEVICE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'ui-settings-general': ['listener', 'listeners', 'remote', 'terminal', 'workspace', 'cwd'],
  'ui-settings-models': ['device', 'devices', 'deviceId'],
  'ui-theme': ['port', 'host'],
  'skin-background': ['path', 'paths'],
  'skin-wallpaper': ['path', 'paths'],
  'dsh-better-sidebar': ['workspace', 'cwd'],
  'task-board': ['workspace', 'cwd'],
}
/** Header names treated as secrets; they travel only when the pair enables keys. */
const SECRET_HEADER = /(authorization|api[-_]?key|token|secret|cookie|password)/iu
const SETTINGS_TRIGGERS = new Set([PROVIDER_NS, ORCH_NS, WEB_NS, DEFAULT_MODEL_NS, PRESET_NS, ...GENERAL_SETTINGS_NAMESPACES])
/** Collections where "keep both" is meaningful and gets a deterministic suffix. */
const KEEP_BOTH_CATEGORIES: ReadonlySet<SyncCategoryId> = new Set(['providers', 'groups', 'roles', 'councils', 'presets', 'tool-groups'])

/**
 * How long a local edit counts as "in flight" for local-wins protection. An
 * incoming value that would otherwise overwrite an edit made within this window
 * is treated as a stale observation instead of a newer truth, so latency never
 * reverts the operator's own action.
 */
const LOCAL_EDIT_GRACE_MS = 8_000

/** Default window under which two edits count as simultaneous. */
const DEFAULT_SIMULTANEOUS_WINDOW_MS = 60_000

/**
 * Per-device settings state that must never travel. This is the single,
 * data-driven exclusion list for the `settings` category: UI bookkeeping
 * (notice/onboarding versions and dismissals), last-opened stamps, window and
 * layout state, and anything timestamp-like describe one machine, not shared
 * intent. Matching is by exact key plus the documented suffixes below, so a
 * real preference such as `welcomeNoticeEnabled` is still synced.
 */
const SETTINGS_DEVICE_STATE_FIELDS: ReadonlySet<string> = new Set([
  'welcomeNoticeVersion', 'welcomeNoticeDismissed', 'noticeVersion', 'noticesVersion',
  'onboardingVersion', 'onboardingCompleted', 'onboardingDismissed', 'onboardingStep',
  'lastOpened', 'lastOpenedAt', 'lastSeen', 'lastSeenAt', 'lastUsedAt',
  'window', 'windowState', 'windowLayout', 'layout', 'layoutState', 'sidebarWidth',
  'panelState', 'uiState', 'scrollState', 'selectedTab', 'activeTab', 'route',
])
/** Timestamp-like keys (e.g. `dismissedAt`, `updatedAt`, `closedAt`, `...Timestamp`). */
const SETTINGS_DEVICE_STATE_PATTERN = /(?:At|Timestamp|Version)$/u

/** Which sync categories one settings namespace can change. */
function categoriesForNamespace(ns: string): readonly SyncCategoryId[] {
  if (ns === PROVIDER_NS) return ['providers']
  if (ns === WEB_NS) return ['search']
  if (ns === DEFAULT_MODEL_NS) return ['default-model']
  if (ns === PRESET_NS) return ['presets']
  if (ns === ORCH_NS) {
    return ['groups', 'catalog', 'mcp', 'roles', 'councils', 'tool-groups', 'permissions', 'settings']
  }
  if ((GENERAL_SETTINGS_NAMESPACES as readonly string[]).includes(ns)) return ['settings']
  return []
}

/** Outcome of one incoming item. */
type ReceiveOutcome = 'applied' | 'ignored' | 'pinned' | 'conflict' | 'pending' | 'blocked'

/** Counts one category pass contributed. */
interface PassCounts {
  applied: number
  pushed: number
  conflicted: number
  pending: number
  blocked: number
}

function emptyCounts(): PassCounts {
  return { applied: 0, pushed: 0, conflicted: 0, pending: 0, blocked: 0 }
}

/** Current local value per category, keyed by item id; `undefined` = category unavailable. */
type LocalItems = Map<string, unknown>

/**
 * Selective sync engine. One instance owns the state file and the peer calls;
 * the Host service shares exactly one per connections directory, and
 * `PeerService` gates the three peer methods with pair bearer authentication.
 */
/** How long a non-winner waits for a peer's first-sync baseline before normal sync. */
const SETUP_PENDING_TIMEOUT_MS = 10 * 60_000

export class ConnectionsSyncEngine {
  private readonly state: SyncStateStore
  private readonly now: () => number
  private readonly debounceMs: number
  private readonly pullMs: number
  private readonly deadlineMs: number
  private readonly editWindowMs: number
  private readonly logSink: ((level: SyncLogEntry['level'], message: string) => void) | undefined
  private readonly progressSink: ((run: SyncRunState) => void) | undefined
  private readonly transport: DeviceTransport
  private timer: ReturnType<typeof setInterval> | undefined
  private pushTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private suspended = false
  /** Depth of in-flight remote applies; user-edit notifications are muted inside. */
  private applyingRemote = 0
  /** Per-pair serialization: one pull/push chain at a time for each device. */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** Live run state per pair (shared across seats through the shared engine). */
  private readonly runs = new Map<string, SyncRunState>()
  /** Cancel flags per pair. */
  private readonly cancelled = new Set<string>()
  /** Last finished report per pair. */
  private readonly reports = new Map<string, SyncRunReport>()
  /**
   * When an identical failure last reached the log, keyed by pair/problem.
   * A pair whose credentials are permanently rejected (a stale pairing on the
   * other device) used to write an incident every 5-minute tick; the same
   * blocked route wrote one per attempt. One row per hour keeps the incident
   * store honest without hiding a new class of failure.
   */
  private readonly failureLoggedAt = new Map<string, number>()
  /** Coalesced immediate sync after a mode change. */
  private readonly modeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Last (or running) one-time setup per pair, reported in status. */
  private readonly setupRuns = new Map<string, SetupRun>()

  /**
   * @param deps - paths, seams, and pacing.
   */
  constructor(private readonly deps: SyncEngineDeps) {
    this.now = deps.now ?? Date.now
    // A local edit must reach an online peer within ~5 s end to end. The push
    // is the only network hop for the originating device, so a sub-2 s debounce
    // (coalescing a burst of settings writes) stays inside that budget.
    this.debounceMs = deps.pushDebounceMs ?? 1_500
    this.pullMs = deps.pullIntervalMs ?? 5 * 60_000
    this.deadlineMs = deps.runDeadlineMs ?? 2 * 60_000
    this.editWindowMs = deps.simultaneousEditWindowMs ?? DEFAULT_SIMULTANEOUS_WINDOW_MS
    this.logSink = deps.log
    this.progressSink = deps.onProgress
    this.transport = deps.transport ?? new DeviceTransport({
      store: deps.store,
      ...deps.fetch === undefined ? {} : { fetch: deps.fetch },
      now: deps.now ?? Date.now,
    })
    this.state = new SyncStateStore(
      deps.connectionsDir,
      () => deps.store.identity().deviceId,
      (message) => { this.logSink?.('warn', message) },
      (category, value) => normalizeValue(category, value, { resolveChain: this.resolveChain }),
    )
    // Migrate before any reader or writer touches the document: a settings
    // event can transact before start(), and the normalized load would
    // otherwise rewrite the legacy shape without its backup.
    try {
      if (this.state.migrateLegacy()) {
        this.logSink?.('info', 'connections sync: migrated sync-state settings to the W70 leaf-merge format')
      }
    } catch (error) {
      this.logSink?.('warn', `connections sync: sync-state migration skipped (${String(error)})`)
    }
  }

  /** Start periodic pull/push and the initial sync. Safe to call once. */
  start(): void {
    // Upgrade the persisted document before the first read/push, with a
    // backup. Idempotent; autoStart=false still migrates (tests/CLI callers).
    try {
      if (this.state.migrateLegacy()) {
        this.logSink?.('info', 'connections sync: migrated sync-state settings to the W70 leaf-merge format')
      }
    } catch (error) {
      this.logSink?.('warn', `connections sync: sync-state migration skipped (${String(error)})`)
    }
    if (this.timer !== undefined || this.deps.autoStart === false) return
    this.timer = setInterval(() => { void this.syncAll() }, this.pullMs)
    this.timer.unref?.()
    void this.syncAll()
  }

  /** Pause periodic sync and cancel in-flight pair runs during light sleep. */
  suspend(): void {
    if (this.disposed) return
    this.suspended = true
    if (this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined }
    if (this.pushTimer !== undefined) { clearTimeout(this.pushTimer); this.pushTimer = undefined }
    for (const timer of this.modeTimers.values()) clearTimeout(timer)
    this.modeTimers.clear()
    for (const pair of this.syncablePairs()) this.cancelled.add(pair.deviceId)
  }

  /** Resume periodic sync after light sleep with one catch-up pass. */
  resume(): void {
    if (this.disposed || !this.suspended) return
    this.suspended = false
    this.cancelled.clear()
    if (this.deps.autoStart === false) return
    if (this.timer === undefined) {
      this.timer = setInterval(() => { void this.syncAll() }, this.pullMs)
      this.timer.unref?.()
    }
    void this.syncAll()
  }

  /** Stop timers; the state file stays. */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    if (this.pushTimer !== undefined) clearTimeout(this.pushTimer)
    for (const timer of this.modeTimers.values()) clearTimeout(timer)
    this.modeTimers.clear()
    this.timer = undefined
    this.pushTimer = undefined
  }

  /**
   * A settings namespace changed.
   *
   * The local item's version vector is bumped *now* (not on the next periodic
   * scan), so an older value arriving from the peer while the edit is still in
   * flight orders as `before` and can never overwrite it. A single coalesced
   * push follows, so the edit reaches an online peer within the debounce budget.
   * @param ns - the namespace that changed.
   */
  onSettingsUpdated(ns: string): void {
    if (this.suspended) return
    if (!SETTINGS_TRIGGERS.has(ns)) return
    if (this.applyingRemote > 0) return
    const categories = categoriesForNamespace(ns)
    if (categories.length === 0) {
      this.schedulePush()
      return
    }
    void this.bumpLocalEdits(categories).finally(() => { this.schedulePush() })
  }

  /** Stamp newly changed local items at edit time, before any network run. */
  private async bumpLocalEdits(categories: readonly SyncCategoryId[]): Promise<void> {
    const devices = this.syncablePairs().map(pair => pair.deviceId)
    await Promise.all(devices.map(deviceId => this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      if (!categories.some(category => state.modes[category] !== 'off')) return
      await this.scanLocal(document, state, categories)
    }).catch(() => {})))
  }

  /** A credential record changed: stamp the key item now, then push. */
  onCredentialUpdated(key: string): void {
    if (!isKeyScope(scopeOf(key))) return
    if (this.applyingRemote > 0) return
    void this.bumpLocalEdits(['provider-keys', 'search']).finally(() => { this.schedulePush() })
  }

  /**
   * A credential reference changed. Only references that a local provider row
   * names are part of the provider-keys category; an unrelated ref costs a set
   * lookup and is ignored.
   * @param ref - the reference whose stored value changed.
   */
  onCredentialReferenceUpdated(ref: string): void {
    if (this.applyingRemote > 0) return
    if (!this.referencedCredentialRefs().has(ref)) return
    void this.bumpLocalEdits(['provider-keys']).finally(() => { this.schedulePush() })
  }

  /** A new pair was accepted: pull immediately (pull-on-connect). */
  onPairAccepted(deviceId: string): void {
    if (this.pairOf(deviceId)?.stick === true) return
    this.schedulePairSync(deviceId)
  }

  /**
   * A pair entry was created. A device that was removed and paired again must
   * behave exactly like a brand-new device: any sync state left behind by an
   * older pair generation is discarded before the first run.
   * @param deviceId - the paired device.
   * @param generation - the new pair entry's opaque generation.
   */
  async onPairCreated(deviceId: string, generation?: string): Promise<void> {
    if (this.pairOf(deviceId)?.stick === true) return
    await this.serialize(deviceId, async () => {
      this.clearPairRuntime(deviceId)
      const current = this.state.load().pairs[deviceId]
      if (current === undefined) return
      if (generation !== undefined && current.pairGeneration === generation) return
      await this.state.transact((document) => {
        const state = document.pairs[deviceId]
        if (state === undefined) return
        if (generation !== undefined && state.pairGeneration === generation) return
        Reflect.deleteProperty(document.pairs, deviceId)
        document.log = document.log.filter(entry => entry.pairId !== deviceId)
      })
    })
  }

  /**
   * A pair was removed (locally or by a peer revoke). Drop its whole sync state
   * entry, per-pair log rows, queued setup, and in-memory run bookkeeping so a
   * later re-pair starts from an empty state. Device-wide pins are intentionally
   * kept: they are a local "never sync this item" choice, not pair data.
   * @param deviceId - the device whose pair went away.
   */
  async forgetPair(deviceId: string): Promise<void> {
    await this.serialize(deviceId, async () => {
      this.clearPairRuntime(deviceId)
      await this.state.transact((document) => {
        Reflect.deleteProperty(document.pairs, deviceId)
        document.log = document.log.filter(entry => entry.pairId !== deviceId)
      })
    })
  }

  /** Forget live timers and progress maps for a pair that no longer exists. */
  private clearPairRuntime(deviceId: string): void {
    const timer = this.modeTimers.get(deviceId)
    if (timer !== undefined) clearTimeout(timer)
    this.modeTimers.delete(deviceId)
    this.cancelled.delete(deviceId)
    this.runs.delete(deviceId)
    this.reports.delete(deviceId)
    this.setupRuns.delete(deviceId)
  }

  private schedulePush(): void {
    if (this.disposed || this.suspended) return
    if (this.pushTimer !== undefined) clearTimeout(this.pushTimer)
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined
      // A local edit only needs to travel outbound; pulling here would add a
      // second manifest round-trip before the change leaves and has nothing to
      // do with the operator's gesture. The periodic pass still pulls.
      void this.pushAll()
    }, this.debounceMs)
    this.pushTimer.unref?.()
  }

  /**
   * Coalesce an immediate pair sync after a mode/keys change so `setMode` is
   * responsive and one gesture does not fan out into fifteen overlapping runs.
   * @param deviceId - the pair whose modes changed.
   */
  private schedulePairSync(deviceId: string): void {
    if (this.disposed || this.suspended) return
    const existing = this.modeTimers.get(deviceId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.modeTimers.delete(deviceId)
      void this.serialize(deviceId, async () => { await this.runPair(deviceId) }).catch(() => {})
    }, 10)
    timer.unref?.()
    this.modeTimers.set(deviceId, timer)
  }

  /**
   * Run one pull/push task per pair with no overlap. A background debounce, a
   * periodic pass, and an operator `Sync now` for the same device queue behind
   * each other, so vectors always advance in commit order.
   */
  private serialize<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(deviceId) ?? Promise.resolve()
    const next = previous.then(task, task)
    const tail = next.then(() => undefined, () => undefined)
    this.chains.set(deviceId, tail)
    void tail.finally(() => {
      if (this.chains.get(deviceId) === tail) this.chains.delete(deviceId)
    })
    return next
  }

  // ── Operator surface ─────────────────────────────────────────────────────

  /** Public status: per-pair matrix, peer modes, effective flow, pins, and log rows. */
  status(): SyncStatusValue {
    const document = this.state.load()
    const pinKeys = Object.keys(document.pins).sort()
    const pairs: SyncPairStatus[] = this.syncablePairs().map((pair) => {
      const state = document.pairs[pair.deviceId] ?? emptyPair()
      const peerModes = { ...defaultModes(), ...state.peerModes }
      const peerCompat = state.peerCompat ?? pair.peerCompat
      const assessment = assessCompat(peerCompat)
      const effective = {} as Record<SyncCategoryId, SyncFlow>
      const categoryPause: Partial<Record<SyncCategoryId, string>> = {}
      for (const category of SYNC_CATEGORIES) {
        const pause = this.pauseReasonFrom(assessment, pair.name, category)
        if (pause !== undefined) {
          categoryPause[category] = pause
          effective[category] = 'paused-incompatible'
          continue
        }
        effective[category] = effectiveFlow(state.modes[category], peerModes[category], category, state.withKeys, state.withGrants === true)
      }
      const runState = this.runs.get(pair.deviceId)
      const setup = this.setupRuns.get(pair.deviceId)
      const allOff = SYNC_CATEGORIES.every(category => state.modes[category] === 'off')
      const setupNeeded = allOff && Object.keys(state.items).length === 0 && state.setupComplete !== true
      return {
        deviceId: pair.deviceId,
        name: pair.name,
        modes: { ...state.modes },
        peerModes,
        effective,
        withKeys: state.withKeys,
        withGrants: state.withGrants === true,
        autoApplyDeletions: state.autoApplyDeletions === true,
        askOnSimultaneousEdits: state.askOnSimultaneousEdits === true,
        pins: pinKeys,
        conflicts: state.conflicts.length,
        pending: state.pending.length,
        ...runState === undefined ? {} : { runState },
        ...state.lastSyncAt === undefined ? {} : { lastSyncAt: state.lastSyncAt },
        setupNeeded,
        ...setup === undefined ? {} : { setup },
        ...peerCompat?.release === undefined ? {} : { peerRelease: peerCompat.release },
        compat: assessment.compat,
        ...Object.keys(categoryPause).length === 0 ? {} : { categoryPause },
        quarantine: state.quarantine?.length ?? 0,
        ...(state.pendingPolicy ?? []).length === 0 ? {} : {
          peerPending: true,
          policyPending: (state.pendingPolicy ?? []).map(entry => entry.category),
        },
        ...state.peerPolicyIssue === undefined ? {} : { peerPolicyIssue: state.peerPolicyIssue },
      }
    })
    return { deviceId: document.deviceId, pairs, pins: this.pinRows(document), log: [...document.log].slice(-50) }
  }

  /**
   * Set one pair/category direction, mirror the opposite direction to the
   * paired device, and reconcile immediately.
   *
   * `provider-keys` is the single control for key transfer: any active mode
   * turns `withKeys` on and `off` turns it off. `permissions` keeps its
   * `withGrants` toggle separate (the UI confirms it inline); `off` clears it.
   * @param deviceId - the paired device.
   * @param category - the category whose direction changed.
   * @param mode - this device's direction.
   */
  async setMode(deviceId: string, category: SyncCategoryId, mode: SyncMode): Promise<void> {
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both') throw new Error(`unknown sync mode ${String(mode)}`)
    const update = await this.applyLocalPolicy(deviceId, category, mode)
    await this.mirrorPolicy(deviceId, [update])
    if (mode !== 'off') this.schedulePairSync(deviceId)
  }

  /**
   * Set every non-sensitive category to one direction in a single atomic write,
   * then run one coalesced reconcile. `provider-keys` and `withGrants` are
   * never turned on in bulk; `off` clears them on both sides (safe direction).
   * @param deviceId - the paired device.
   * @param mode - direction applied to the bulk categories.
   */
  async setModes(deviceId: string, mode: SyncMode): Promise<void> {
    if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both') throw new Error(`unknown sync mode ${String(mode)}`)
    const selfName = this.selfName()
    const updates = await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      const categories = mode === 'off'
        ? SYNC_CATEGORIES
        : SYNC_CATEGORIES.filter(category => category !== 'provider-keys')
      for (const category of categories) state.modes[category] = mode
      if (mode === 'off') {
        state.withKeys = false
        state.withGrants = false
      }
      const sensitive = mode === 'off'
      this.log(
        document,
        sensitive ? 'warn' : 'info',
        `set all categories ${mode} for ${deviceId} by ${selfName}`
          + (mode === 'off' ? ' (provider keys and standing grants off)' : ' (provider keys and standing grants untouched)'),
        { pairId: deviceId, action: 'scan' },
      )
      return categories.map((category): SyncPolicyUpdate => ({
        category,
        mode: mirrorMode(mode),
        ...category === 'provider-keys' ? { withKeys: false } : {},
        ...category === 'permissions' ? { withGrants: mode === 'off' ? false : state.withGrants === true } : {},
      }))
    })
    await this.mirrorPolicy(deviceId, updates)
    // Exactly one scheduled run for the whole bulk gesture, never fifteen.
    if (mode !== 'off') this.schedulePairSync(deviceId)
  }

  /** Enable/disable key transfer for one pair and mirror it to the peer. */
  async setKeys(deviceId: string, enabled: boolean): Promise<void> {
    const selfName = this.selfName()
    const update = await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.withKeys = enabled
      this.log(document, 'warn', `${enabled ? 'enabled' : 'disabled'} provider keys for ${deviceId} by ${selfName}`, {
        pairId: deviceId, category: 'provider-keys', action: 'scan',
      })
      return {
        category: 'provider-keys' as const,
        mode: mirrorMode(state.modes['provider-keys']),
        withKeys: enabled,
      }
    })
    await this.mirrorPolicy(deviceId, [update])
    this.schedulePairSync(deviceId)
  }

  /** Enable/disable standing permission grants for one pair and mirror it. */
  async setGrants(deviceId: string, enabled: boolean): Promise<void> {
    const selfName = this.selfName()
    const update = await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.withGrants = enabled
      this.log(document, 'warn', `${enabled ? 'enabled' : 'disabled'} standing grants for ${deviceId} by ${selfName}`, {
        pairId: deviceId, category: 'permissions', action: 'scan',
      })
      return {
        category: 'permissions' as const,
        mode: mirrorMode(state.modes.permissions),
        withGrants: enabled,
      }
    })
    await this.mirrorPolicy(deviceId, [update])
    this.schedulePairSync(deviceId)
  }

  /** This device's display name for log rows naming the caller. */
  private selfName(): string {
    const identity = this.deps.store.identity()
    return identity.name === '' ? identity.deviceId : identity.name
  }

  /**
   * Apply one local policy change and return the update to mirror to the peer.
   * Sensitive changes (`provider-keys`, `withKeys`, `withGrants`) always write a
   * `warn` row naming this device.
   */
  private async applyLocalPolicy(deviceId: string, category: SyncCategoryId, mode: SyncMode): Promise<SyncPolicyUpdate> {
    const selfName = this.selfName()
    return await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      const beforeKeys = state.withKeys
      const beforeGrants = state.withGrants === true
      state.modes[category] = mode
      if (category === 'provider-keys') state.withKeys = mode !== 'off'
      if (category === 'permissions' && mode === 'off') state.withGrants = false
      const sensitive = category === 'provider-keys' || category === 'permissions'
        || beforeKeys !== state.withKeys || beforeGrants !== (state.withGrants === true)
      const detail = `${category} ${mode}`
        + (category === 'provider-keys' ? `, withKeys ${state.withKeys ? 'on' : 'off'}` : '')
        + (category === 'permissions' ? `, withGrants ${state.withGrants === true ? 'on' : 'off'}` : '')
      this.log(document, sensitive ? 'warn' : 'info', `policy set by ${selfName}: ${detail}`, {
        pairId: deviceId, category, action: 'scan',
      })
      return {
        category,
        mode: mirrorMode(mode),
        ...category === 'provider-keys' ? { withKeys: state.withKeys } : {},
        ...category === 'permissions' ? { withGrants: state.withGrants === true } : {},
      }
    })
  }

  /**
   * Apply a policy change mirrored from the paired device over the sealed
   * `/api/connections/pair/sync-policy` control route. The sender already
   * mirrored the direction for this side. Sensitive changes write a `warn` row
   * naming the caller device.
   * @param callerDeviceId - the paired device that made the change.
   * @param update - the mirrored policy update.
   * @returns `{ ok: true }` once persisted.
   */
  async applyPeerPolicy(callerDeviceId: string, update: SyncPolicyUpdate): Promise<{ ok: boolean }> {
    if (!SYNC_CATEGORIES.includes(update.category)) throw new Error(`unknown sync category ${String(update.category)}`)
    if (update.mode !== 'off' && update.mode !== 'send' && update.mode !== 'receive' && update.mode !== 'both') {
      throw new Error(`unknown sync mode ${String(update.mode)}`)
    }
    const callerName = this.pairOf(callerDeviceId)?.name ?? callerDeviceId
    await this.state.transact((document) => {
      const state = ensurePair(document, callerDeviceId)
      const beforeKeys = state.withKeys
      const beforeGrants = state.withGrants === true
      state.modes[update.category] = update.mode
      if (update.category === 'provider-keys') {
        state.withKeys = update.withKeys === undefined ? update.mode !== 'off' : update.withKeys
      }
      if (update.category === 'permissions') {
        if (update.withGrants !== undefined) state.withGrants = update.withGrants
        else if (update.mode === 'off') state.withGrants = false
      }
      const sensitive = update.category === 'provider-keys' || update.category === 'permissions'
        || beforeKeys !== state.withKeys || beforeGrants !== (state.withGrants === true)
      const detail = `${update.category} ${update.mode}`
        + (update.category === 'provider-keys' ? `, withKeys ${state.withKeys ? 'on' : 'off'}` : '')
        + (update.category === 'permissions' ? `, withGrants ${state.withGrants === true ? 'on' : 'off'}` : '')
      this.log(document, sensitive ? 'warn' : 'info', `policy from ${callerName}: ${detail}`, {
        pairId: callerDeviceId, category: update.category, action: 'scan',
      })
    })
    if (update.mode !== 'off') this.schedulePairSync(callerDeviceId)
    return { ok: true }
  }

  /**
   * Deliver mirrored policy updates to the peer. A delivered update clears its
   * queued entry and records the peer's mirrored mode immediately so the UI
   * does not flash `peer off`; an older peer (404) or a non-full-access pairing
   * (403) is recorded as a visible issue and stops retrying the remaining
   * updates in the batch; an offline peer keeps the updates queued for the next
   * run.
   */
  private async mirrorPolicy(deviceId: string, updates: readonly SyncPolicyUpdate[]): Promise<void> {
    if (updates.length === 0) return
    let offline = false
    for (let index = 0; index < updates.length; index += 1) {
      const update = updates[index]
      if (update === undefined) continue
      if (offline) {
        await this.queuePolicy(deviceId, update)
        continue
      }
      let result: { ok: boolean; status?: number; code?: string }
      try {
        result = await this.sendPolicyControl(deviceId, update)
      } catch {
        result = { ok: false }
      }
      if (result.ok) {
        await this.clearPendingPolicy(deviceId, update.category)
        await this.recordPeerPolicyMode(deviceId, update.category, update.mode)
        await this.setPeerPolicyIssue(deviceId, undefined)
        continue
      }
      if (result.status === 404 || result.code === 'peer/not-found') {
        await this.clearPendingPolicyCategories(deviceId, updates.slice(index).map(entry => entry.category))
        await this.setPeerPolicyIssue(deviceId, 'unsupported')
        return
      }
      if (result.status === 403 || result.code === 'peer/forbidden') {
        await this.clearPendingPolicyCategories(deviceId, updates.slice(index).map(entry => entry.category))
        await this.setPeerPolicyIssue(deviceId, 'forbidden')
        return
      }
      offline = true
      await this.queuePolicy(deviceId, update)
    }
  }

  /** Send one sealed policy control message to the peer. */
  private async sendPolicyControl(
    deviceId: string,
    update: SyncPolicyUpdate,
  ): Promise<{ ok: boolean; status?: number; code?: string }> {
    const pair = this.pairOf(deviceId)
    const secret = this.deps.store.secretFor(deviceId)
    if (pair === undefined || secret === undefined) return { ok: false }
    if (this.deps.policyControl !== undefined) return await this.deps.policyControl(pair, update)
    const identity = this.deps.store.identity()
    return await this.deps.store.postSealedResult(
      pair,
      '/api/connections/pair/sync-policy',
      identity.deviceId,
      secret.sealKey,
      update,
      // Bound the wait so a blackholed endpoint never stalls the operator's
      // change; an unreachable peer queues the update for the next run.
      { timeoutMs: 4_000 },
    )
  }

  /** Queue one policy update for an offline peer; latest per category wins. */
  private async queuePolicy(deviceId: string, update: SyncPolicyUpdate): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      const existing = (state.pendingPolicy ?? []).filter(entry => entry.category !== update.category)
      state.pendingPolicy = [...existing, update].slice(-SYNC_CATEGORIES.length)
    })
  }

  /** Drop one category's queued policy update. */
  private async clearPendingPolicy(deviceId: string, category: SyncCategoryId): Promise<void> {
    await this.clearPendingPolicyCategories(deviceId, [category])
  }

  /** Drop multiple categories' queued policy updates in one transaction. */
  private async clearPendingPolicyCategories(deviceId: string, categories: readonly SyncCategoryId[]): Promise<void> {
    if (categories.length === 0) return
    const drop = new Set(categories)
    await this.state.transact((document) => {
      const state = document.pairs[deviceId]
      if (state === undefined || state.pendingPolicy === undefined) return
      const remaining = state.pendingPolicy.filter(entry => !drop.has(entry.category))
      if (remaining.length === 0) Reflect.deleteProperty(state, 'pendingPolicy')
      else state.pendingPolicy = remaining
    })
  }

  /** Record the peer's mirrored mode locally right after a successful `/sync-policy` call. */
  private async recordPeerPolicyMode(deviceId: string, category: SyncCategoryId, mode: SyncMode): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.peerModes = { ...defaultModes(), ...state.peerModes, [category]: mode }
    })
  }

  /** Record (or clear) why the peer did not accept a mirrored policy change. */
  private async setPeerPolicyIssue(deviceId: string, issue: 'unsupported' | 'forbidden' | undefined): Promise<void> {
    await this.state.transact((document) => {
      const state = document.pairs[deviceId]
      if (state === undefined) return
      if (issue === undefined) {
        if (state.peerPolicyIssue !== undefined) Reflect.deleteProperty(state, 'peerPolicyIssue')
      } else if (state.peerPolicyIssue !== issue) {
        state.peerPolicyIssue = issue
      }
    })
  }

  /** Deliver queued policy updates on the next run/reconnect. */
  private async flushPolicyPending(deviceId: string): Promise<void> {
    const pending = this.state.load().pairs[deviceId]?.pendingPolicy
    if (pending === undefined || pending.length === 0) return
    for (let index = 0; index < pending.length; index += 1) {
      const update = pending[index]
      if (update === undefined) continue
      let result: { ok: boolean; status?: number; code?: string }
      try {
        result = await this.sendPolicyControl(deviceId, update)
      } catch {
        return
      }
      if (result.ok) {
        await this.clearPendingPolicy(deviceId, update.category)
        await this.recordPeerPolicyMode(deviceId, update.category, update.mode)
        await this.setPeerPolicyIssue(deviceId, undefined)
        continue
      }
      if (result.status === 404 || result.code === 'peer/not-found') {
        await this.clearPendingPolicyCategories(deviceId, pending.slice(index).map(entry => entry.category))
        await this.setPeerPolicyIssue(deviceId, 'unsupported')
        return
      }
      if (result.status === 403 || result.code === 'peer/forbidden') {
        await this.clearPendingPolicyCategories(deviceId, pending.slice(index).map(entry => entry.category))
        await this.setPeerPolicyIssue(deviceId, 'forbidden')
        return
      }
      return
    }
  }

  /** Opt in/out of applying peer deletions without a per-item Apply. */
  async setAutoApplyDeletions(deviceId: string, enabled: boolean): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.autoApplyDeletions = enabled
      this.log(document, 'warn', `${enabled ? 'enabled' : 'disabled'} automatic deletions for ${deviceId}`, { pairId: deviceId, action: 'scan' })
    })
  }

  /**
   * Opt in/out of blocking on a genuinely simultaneous edit. Default off: the
   * last edit wins silently and is recorded as an undoable activity row.
   * @param deviceId - the paired device.
   * @param enabled - true to ask the operator on simultaneous edits.
   */
  async setAskOnSimultaneousEdits(deviceId: string, enabled: boolean): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.askOnSimultaneousEdits = enabled
      this.log(document, 'warn', `${enabled ? 'enabled' : 'disabled'} ask-on-simultaneous for ${deviceId}`, { pairId: deviceId, action: 'scan' })
    })
    // Turning the ask off auto-resolves any blocking rows it was holding.
    if (!enabled) await this.autoResolveConflicts(deviceId)
  }

  /** Pin one item locally ("this device only"). */
  async pin(category: SyncCategoryId, itemId: string): Promise<void> {
    if (!isSyncId(itemId)) throw new Error('pin needs a valid item id')
    await this.state.transact((document) => {
      document.pins[`${category}:${itemId}`] = true
      this.log(document, 'info', `pinned ${category}:${itemId}`, { category, itemId, action: 'scan' })
    })
  }

  /** Remove a local pin. */
  async unpin(category: SyncCategoryId, itemId: string): Promise<void> {
    await this.state.transact((document) => {
      Reflect.deleteProperty(document.pins, `${category}:${itemId}`)
      this.log(document, 'info', `unpinned ${category}:${itemId}`, { category, itemId, action: 'scan' })
    })
    this.schedulePush()
  }

  /** Every pin as expandable UI rows. */
  listPins(): SyncPinRow[] {
    return this.pinRows(this.state.load())
  }

  /** Open conflicts, optionally narrowed to one pair. */
  listConflicts(deviceId?: string): SyncConflict[] {
    const document = this.state.load()
    const devices = deviceId === undefined ? Object.keys(document.pairs) : [deviceId]
    return devices.flatMap((device) => {
      const name = this.pairOf(device)?.name ?? 'peer'
      return (document.pairs[device]?.conflicts ?? []).map((conflict) => {
        const summary = conflict.summary
          ?? conflictSummary(conflict.category, conflict.itemId, conflict.mine, conflict.theirs, conflict.diff, name)
        return { ...conflict, summary }
      })
    })
  }

  /** Pending deletions, optionally narrowed to one pair. */
  listPending(deviceId?: string): SyncPendingDeletion[] {
    const document = this.state.load()
    const devices = deviceId === undefined ? Object.keys(document.pairs) : [deviceId]
    return devices.flatMap(device => (document.pairs[device]?.pending ?? []).map(pending => ({ ...pending })))
  }

  /** Pending deletions for one category item, for per-page surfacing. */
  pendingFor(category: SyncCategoryId, itemId: string): SyncPendingDeletion[] {
    return this.listPending().filter(pending => pending.category === category && pending.itemId === itemId)
  }

  /** Last 50 log rows. */
  listLog(): SyncLogEntry[] {
    return [...this.state.load().log].slice(-50)
  }

  /** The most recent run report for one pair. */
  report(deviceId?: string): SyncRunReport | undefined {
    if (deviceId !== undefined) return this.reports.get(deviceId)
    return [...this.reports.values()].sort((left, right) => right.finishedAt - left.finishedAt)[0]
  }

  /** Request cancellation of a running pair (or every pair). */
  cancel(deviceId?: string): void {
    const devices = deviceId === undefined ? [...this.runs.keys()] : [deviceId]
    for (const device of devices) {
      const run = this.runs.get(device)
      if (run === undefined || run.phase === 'idle' || run.phase === 'done' || run.phase === 'error') continue
      this.cancelled.add(device)
      this.updateRun(device, { cancelling: true })
    }
  }

  /**
   * Resolve one conflict convergently: merge both vectors and bump once so the
   * result dominates both sides and the peer's mirror row clears.
   * @param deviceId - the pair the conflict belongs to.
   * @param conflictIdValue - conflict id.
   * @param choice - keep local (`mine`), take the peer (`theirs`), or keep both.
   */
  async resolveConflict(deviceId: string, conflictIdValue: string, choice: 'mine' | 'theirs' | 'both'): Promise<void> {
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      const index = state.conflicts.findIndex(conflict => conflict.id === conflictIdValue)
      if (index < 0) throw new Error(`no conflict ${conflictIdValue}`)
      const conflict = state.conflicts[index] as SyncConflict
      const key = itemKey(conflict.category, conflict.itemId)
      const stored = state.items[key]
      const merged = mergeVectors(mergeVectors(stored?.vector ?? {}, conflict.mineVector), conflict.theirsVector)
      // One bump after merging both prior vectors: the decision dominates both
      // sides, so a later ordinary edit on either device is a plain change.
      const resolvedVector = nextVector(document, merged)
      let itemId = conflict.itemId
      let chosen: unknown
      if (choice === 'mine') {
        chosen = conflict.mine
        this.log(document, 'info', `conflict ${conflictIdValue}: kept mine`, {
          pairId: deviceId, category: conflict.category, itemId: conflict.itemId, action: 'resolved', reason: 'mine',
        })
      } else if (choice === 'theirs') {
        chosen = conflict.theirs
        await this.applyValue(conflict.category, conflict.itemId, conflict.theirs, state)
        this.log(document, 'info', `conflict ${conflictIdValue}: took theirs`, {
          pairId: deviceId, category: conflict.category, itemId: conflict.itemId, action: 'resolved', reason: 'theirs',
        })
      } else {
        if (!KEEP_BOTH_CATEGORIES.has(conflict.category)) {
          throw new Error('keep-both is only meaningful for collection categories')
        }
        itemId = await this.bothItemId(conflict.category, conflict.itemId, deviceId)
        chosen = conflict.theirs
        await this.applyValue(conflict.category, itemId, conflict.theirs, state)
        this.log(document, 'info', `conflict ${conflictIdValue}: kept both as ${itemId}`, {
          pairId: deviceId, category: conflict.category, itemId, action: 'resolved', reason: 'both',
        })
      }
      const hash = this.hashOf(conflict.category, chosen)
      state.items[itemKey(conflict.category, itemId)] = {
        hash,
        vector: resolvedVector,
        baseHash: hash,
        baseVector: resolvedVector,
        updatedAt: this.now(),
      }
      state.conflicts = state.conflicts.filter(entry => entry.id !== conflictIdValue)
      const decidedAt = this.now()
      if (state.resolved === undefined) state.resolved = {}
      state.resolved[conflict.id] = {
        conflictId: conflict.id,
        category: conflict.category,
        itemId,
        hash,
        vector: resolvedVector,
        decidedAt,
        decidedBy: document.deviceId,
        at: decidedAt,
      }
      this.boundResolutions(state)
      const resolution = this.buildResolution(
        document, state, deviceId, conflict, itemId, chosen, hash, resolvedVector, decidedAt,
      )
      // Queue before sending: a failed immediate delivery is retried on the
      // next run instead of being lost with the process.
      state.pendingResolutions = [
        ...(state.pendingResolutions ?? []).filter(entry => entry.conflictId !== resolution.conflictId),
        resolution,
      ].slice(-200)
    })
    // Deliver the shared decision and then the merged value, best effort. An
    // offline or slow peer must never hold the resolve call open; the next run
    // flushes the queued resolution first.
    void this.serialize(deviceId, async () => {
      await this.flushResolutions(deviceId).catch(() => {})
      await this.pushTo(deviceId).catch(() => {})
    }).catch(() => {})
  }

  /** Build the wire resolution for one decided conflict. */
  private buildResolution(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    conflict: SyncConflict,
    itemId: string,
    chosen: unknown,
    hash: string,
    vector: VersionVector,
    decidedAt: number,
  ): SyncResolution {
    const base: SyncResolution = {
      conflictId: conflict.id,
      category: conflict.category,
      itemId,
      hash,
      vector,
      decidedAt,
      decidedBy: document.deviceId,
      peerId: deviceId,
    }
    const encoded = encodeForPeer(conflict.category, asJson(chosen), this.targetVersion(state.peerCompat, conflict.category))
    if (conflict.category !== 'provider-keys') return { ...base, value: encoded }
    const secret = this.deps.store.secretFor(deviceId)
    if (secret === undefined) return base
    return { ...base, sealed: this.sealValue(secret.sealKey, conflict.category, itemId, encoded) }
  }

  /** Keep the retained decision list bounded. */
  private boundResolutions(state: SyncPairState): void {
    const entries = Object.entries(state.resolved ?? {})
    if (entries.length <= 200) return
    entries.sort((left, right) => left[1].at - right[1].at)
    const keep = entries.slice(entries.length - 200)
    state.resolved = Object.fromEntries(keep)
  }

  /** Apply one pending deletion. */
  async applyDeletion(deviceId: string, pendingId: string): Promise<void> {
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      const index = state.pending.findIndex(entry => entry.id === pendingId)
      if (index < 0) throw new Error(`no pending deletion ${pendingId}`)
      const pending = state.pending[index] as SyncPendingDeletion
      const key = itemKey(pending.category, pending.itemId)
      const result = await this.deleteValue(pending.category, pending.itemId)
      if (!result.deleted) {
        // Non-owned (shipped/bundled) skill: keep it and pin it so it never
        // resurrects as a deletion loop, and tell the operator why.
        document.pins[key] = true
        const current = await this.readValue(pending.category, pending.itemId, state)
        const hash = this.hashOf(pending.category, current)
        state.items[key] = {
          ...(state.items[key] ?? { hash, vector: {}, updatedAt: this.now() }),
          hash,
          vector: nextVector(document, mergeVectors(state.items[key]?.vector ?? {}, pending.vector)),
          updatedAt: this.now(),
        }
        state.pending.splice(index, 1)
        this.log(document, 'warn', `kept ${pending.category}:${pending.itemId}: ${result.reason ?? 'not owned'}`, {
          pairId: deviceId, category: pending.category, itemId: pending.itemId, action: 'blocked', reason: result.reason ?? 'not-owned',
        })
        return
      }
      state.items[key] = {
        hash: this.hashOf(pending.category, undefined),
        vector: nextVector(document, mergeVectors(state.items[key]?.vector ?? {}, pending.vector)),
        baseHash: this.hashOf(pending.category, undefined),
        deleted: true,
        updatedAt: this.now(),
      }
      state.pending.splice(index, 1)
      this.log(document, 'info', `applied deletion ${pending.category}:${pending.itemId}`, {
        pairId: deviceId, category: pending.category, itemId: pending.itemId, action: 'applied',
      })
    })
  }

  /** Keep one pending deletion: pin the item and tell the peer it still exists. */
  async keepDeletion(deviceId: string, pendingId: string): Promise<void> {
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      const index = state.pending.findIndex(entry => entry.id === pendingId)
      if (index < 0) throw new Error(`no pending deletion ${pendingId}`)
      const pending = state.pending[index] as SyncPendingDeletion
      document.pins[itemKey(pending.category, pending.itemId)] = true
      const key = itemKey(pending.category, pending.itemId)
      const current = await this.readValue(pending.category, pending.itemId, state)
      const hash = this.hashOf(pending.category, current)
      state.items[key] = {
        hash,
        vector: nextVector(document, mergeVectors(state.items[key]?.vector ?? {}, pending.vector)),
        baseHash: hash,
        updatedAt: this.now(),
      }
      state.pending.splice(index, 1)
      this.log(document, 'info', `kept (pinned) ${pending.category}:${pending.itemId}`, {
        pairId: deviceId, category: pending.category, itemId: pending.itemId, action: 'kept',
      })
    })
    this.schedulePairSync(deviceId)
  }

  /**
   * Undo the last incoming change this device applied to one item. The stored
   * previous value is restored, its vector bumps so the undo reaches the peer as
   * a plain change, and only that item is touched.
   * @param deviceId - the pair whose incoming change should be undone.
   * @param category - the item's category.
   * @param itemId - the item id.
   */
  async undoApplied(deviceId: string, category: SyncCategoryId, itemId: string): Promise<void> {
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      const key = itemKey(category, itemId)
      const meta = state.items[key]
      if (meta === undefined || meta.previousAt === undefined) throw new Error(`nothing to undo for ${category}:${itemId}`)
      const previous = meta.previousValue
      await this.applyValue(category, itemId, previous, state)
      const hash = this.hashOf(category, previous)
      const vector = nextVector(document, meta.vector)
      state.items[key] = {
        hash, vector, baseHash: hash, baseVector: vector, updatedAt: this.now(), editedAt: this.now(),
      }
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === itemId))
      this.log(document, 'info', `undo applied ${category}:${itemId} from ${deviceId}`, {
        pairId: deviceId, category, itemId, action: 'resolved', reason: 'undo',
      })
    })
    this.schedulePairSync(deviceId)
  }

  /** Pull then push for one pair, or every pair when omitted. */
  async syncNow(deviceId?: string): Promise<SyncStatusValue> {
    const devices = deviceId === undefined
      ? this.deps.store.listPairs().map(pair => pair.deviceId)
      : [deviceId]
    // An explicit run supersedes a mode-change run that has not fired yet, so
    // a stale debounce cannot race the operator's Sync now with an older edit.
    for (const device of devices) {
      const timer = this.modeTimers.get(device)
      if (timer !== undefined) clearTimeout(timer)
      this.modeTimers.delete(device)
    }
    await Promise.all(devices.map(device => this.serialize(device, async () => { await this.runPair(device) })))
    return this.status()
  }

  /**
   * One-time baseline setup. `adopt-theirs` pulls the peer's values as this
   * device's baseline, `send-mine` pushes this device's values for the peer to
   * adopt, and `merge` just turns both sides on and lets first-contact rules
   * surface genuine differences. Every strategy then sets Both locally and
   * asks the peer to do the same over its sealed control channel.
   * @param deviceId - the paired device.
   * @param strategy - baseline direction.
   * @param requested - categories; defaults to every category except provider keys.
   * @returns the new status, the setup run, and whether the peer is still pending.
   */
  async setup(
    deviceId: string,
    strategy: SetupStrategy,
    requested?: readonly SyncCategoryId[],
  ): Promise<{ status: SyncStatusValue; setup: SetupRun; peerPending: boolean }> {
    if (!SETUP_STRATEGIES.includes(strategy)) throw new Error(`unknown setup strategy ${String(strategy)}`)
    if (this.pairOf(deviceId) === undefined) throw new Error(`device ${deviceId} is not paired`)
    const categories = (requested ?? SYNC_CATEGORIES.filter(category => category !== 'provider-keys'))
      .filter((category, index, all) => SYNC_CATEGORIES.includes(category) && all.indexOf(category) === index)
    if (categories.length === 0) throw new Error('setup needs at least one category')
    const startedAt = this.now()
    const self = this.state.load().deviceId
    const local: SetupDecision = {
      strategy,
      source: strategy === 'adopt-theirs' ? deviceId : strategy === 'send-mine' ? self : null,
      decidedBy: self,
      decidedAt: startedAt,
      categories,
    }
    const existing = this.state.load().pairs[deviceId]?.setupDecision
    let decision = combineSetupDecision(existing, local)
    const run: SetupRun = {
      strategy: decision.strategy,
      categories: decision.categories,
      phase: 'running',
      peerPending: false,
      startedAt,
    }
    this.setupRuns.set(deviceId, run)

    // Both locally before anything travels, so the follow-up pull/push is
    // allowed through this side's mode gate. The execution itself waits for the
    // decision exchange below: only the winning origin runs the direction.
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      for (const category of decision.categories) state.modes[category] = 'both'
      state.setupDecision = decision
      if (decision.decidedBy === self) state.setupPending = { ...decision, at: startedAt }
      else delete state.setupPending
      this.log(document, 'info', `setup ${decision.strategy} for ${deviceId} (${decision.categories.join(', ')})`, {
        pairId: deviceId, action: 'scan',
      })
    })

    let peerPending = false
    let error: string | undefined
    try {
      // Exchange decisions with the peer before running anything. The reply
      // carries the peer's own choice, so a simultaneous or opposite choice
      // converges on one winner and only that device runs the baseline pass.
      const reply = await this.sendSetupControl(deviceId, decision)
      if (!reply.delivered) {
        peerPending = decision.decidedBy === self
      } else if (reply.peerDecision !== undefined) {
        decision = await this.reconcileSetupDecision(deviceId, decision, reply.peerDecision, startedAt)
        if (decision.decidedBy !== self) {
          await this.markSetupComplete(deviceId)
          peerPending = false
        }
      }
    } catch (cause) {
      error = messageOf(cause)
      peerPending = decision.decidedBy === self
    }
    // A scheduled run delivers a queued control and executes the winning
    // direction as soon as both decisions are known — the next run, not only a
    // peer reconnect.
    this.schedulePairSync(deviceId)
    const finished: SetupRun = {
      ...run,
      strategy: decision.strategy,
      categories: decision.categories,
      phase: error === undefined ? 'done' : 'error',
      peerPending,
      finishedAt: this.now(),
      ...error === undefined ? {} : { lastError: error },
    }
    this.setupRuns.set(deviceId, finished)
    return { status: this.status(), setup: finished, peerPending }
  }

  /**
   * Apply a peer's sealed setup control message: set Both for the selected
   * categories and fold the peer's decision into this side's. Returns the
   * winner so the caller can converge on the same rule.
   * @param callerDeviceId - the paired sender.
   * @param categories - requested categories.
   * @param strategy - baseline direction the sender used.
   * @param meta - the sender's decision id, clock, and source device.
   * @returns the winning decision both sides should act on.
   */
  async applyPeerSetup(
    callerDeviceId: string,
    categories: readonly SyncCategoryId[],
    strategy: SetupStrategy,
    meta: { readonly decidedAt?: number; readonly decidedBy?: string; readonly source?: string | null } = {},
  ): Promise<SetupDecision> {
    const selected = categories.filter(category => SYNC_CATEGORIES.includes(category))
    const self = this.state.load().deviceId
    const incoming: SetupDecision = {
      strategy,
      categories: selected,
      decidedBy: typeof meta.decidedBy === 'string' && meta.decidedBy !== '' ? meta.decidedBy : callerDeviceId,
      decidedAt: typeof meta.decidedAt === 'number' ? meta.decidedAt : this.now(),
      source: meta.source !== undefined
        ? meta.source
        : strategy === 'adopt-theirs' ? self : strategy === 'send-mine' ? callerDeviceId : null,
    }
    let winner = incoming
    await this.state.transact((document) => {
      const state = ensurePair(document, callerDeviceId)
      for (const category of selected) state.modes[category] = 'both'
      winner = combineSetupDecision(state.setupDecision, incoming)
      state.setupDecision = winner
      if (winner.decidedBy === document.deviceId) {
        // This device owns the winning direction. Keep (or create) a queued
        // setup only while the pass has not completed, so a stale peer replay
        // does not run the same baseline twice.
        if (state.setupComplete !== true) state.setupPending = { ...winner, at: winner.decidedAt }
      } else {
        state.setupComplete = true
        delete state.setupPending
      }
      const overridden = state.setupDecision !== undefined && winner.decidedBy !== incoming.decidedBy
      this.log(document, 'info', `received setup from ${callerDeviceId} (${selected.join(', ')})`
        + (overridden ? `; ${winner.decidedBy} wins the shared decision` : ''), {
        pairId: callerDeviceId, action: 'scan', ...overridden ? { reason: 'tie-break' as const } : {},
      })
    })
    if (winner.decidedBy === self) this.schedulePairSync(callerDeviceId)
    return winner
  }

  /** Fold a peer's setup decision into the local one and persist the winner. */
  private async reconcileSetupDecision(
    deviceId: string,
    current: SetupDecision,
    peer: SetupDecision,
    at: number,
  ): Promise<SetupDecision> {
    let winner = current
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      winner = combineSetupDecision(state.setupDecision ?? current, peer)
      state.setupDecision = winner
      if (winner.decidedBy === document.deviceId) state.setupPending = { ...winner, at }
      else {
        state.setupComplete = true
        delete state.setupPending
      }
      this.log(document, 'info', `setup decision for ${deviceId}: ${winner.decidedBy} (${winner.strategy})`, {
        pairId: deviceId, action: 'scan',
      })
    })
    return winner
  }

  /** Mark a pair's one-time setup settled and drop any queued control. */
  private async markSetupComplete(deviceId: string): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.setupComplete = true
      delete state.setupPending
    })
  }

  /** Update the reported setup run after a queued pass settles. */
  private finishSetupRun(deviceId: string, phase: SetupRun['phase'], lastError?: string): void {
    const run = this.setupRuns.get(deviceId)
    if (run === undefined) return
    this.setupRuns.set(deviceId, {
      ...run,
      phase,
      peerPending: false,
      finishedAt: this.now(),
      ...lastError === undefined ? {} : { lastError },
    })
  }

  /**
   * Send (or retry) the sealed setup control message for one pair and read the
   * peer's decision from the reply.
   */
  private async sendSetupControl(
    deviceId: string,
    decision: SetupDecision,
  ): Promise<{ delivered: boolean; peerDecision?: SetupDecision }> {
    const pair = this.pairOf(deviceId)
    const secret = this.deps.store.secretFor(deviceId)
    if (pair === undefined || secret === undefined) return { delivered: false }
    const identity = this.deps.store.identity()
    const result = await this.deps.store.postSealedResult(
      pair,
      '/api/connections/pair/sync-setup',
      identity.deviceId,
      secret.sealKey,
      {
        strategy: decision.strategy,
        categories: decision.categories,
        decidedBy: decision.decidedBy,
        decidedAt: decision.decidedAt,
        source: decision.source,
      },
    )
    const peerDecision = readPeerSetupDecision(result.data)
    return { delivered: result.ok, ...peerDecision === undefined ? {} : { peerDecision } }
  }

  /**
   * Execute the winning first-sync direction exactly once: the source device
   * pushes its settings, every other device adopts them.
   */
  private async runSetupDirection(deviceId: string, decision: SetupDecision): Promise<void> {
    if (decision.strategy === 'merge') return
    const self = this.state.load().deviceId
    if (decision.source === self) {
      await this.pushTo(deviceId, { baselineCategories: decision.categories })
      return
    }
    await this.adoptTheirs(deviceId, decision.categories)
  }

  /**
   * Retry a queued setup on the next run. Sends the decision, folds the peer's
   * reply, and only the winning origin executes the baseline pass.
   */
  private async flushSetupPending(deviceId: string): Promise<void> {
    const pending = this.state.load().pairs[deviceId]?.setupPending
    if (pending === undefined) return
    const decision: SetupDecision = {
      strategy: pending.strategy,
      source: pending.source,
      decidedBy: pending.decidedBy,
      decidedAt: pending.decidedAt,
      categories: pending.categories,
    }
    const self = this.state.load().deviceId
    let reply: { delivered: boolean; peerDecision?: SetupDecision }
    try {
      reply = await this.sendSetupControl(deviceId, decision)
    } catch {
      return
    }
    if (!reply.delivered) return
    let winner = decision
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      winner = combineSetupDecision(state.setupDecision ?? decision, reply.peerDecision ?? decision)
      state.setupDecision = winner
      if (winner.decidedBy === document.deviceId) state.setupPending = { ...winner, at: winner.decidedAt }
      else delete state.setupPending
    })
    if (winner.decidedBy !== self) {
      // The peer owns the direction; it runs the baseline and we just follow.
      await this.markSetupComplete(deviceId)
      this.finishSetupRun(deviceId, 'done')
      return
    }
    try {
      await this.runSetupDirection(deviceId, winner)
      await this.markSetupComplete(deviceId)
      this.finishSetupRun(deviceId, 'done')
    } catch (cause) {
      // Keep the pending marker; the next run retries the whole setup.
      this.finishSetupRun(deviceId, 'error', messageOf(cause))
    }
  }

  /**
   * Pull every selected category and apply the peer's values as this device's
   * baseline. No conflict is opened: this is a directed first sync.
   * @param deviceId - the paired device.
   * @param categories - categories to adopt.
   * @returns number of applied items.
   */
  private async adoptTheirs(deviceId: string, categories: readonly SyncCategoryId[]): Promise<number> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return 0
    const manifest = await this.invoke<SyncManifest>(pair, 'syncManifest', undefined)
    await this.recordPeerModes(deviceId, manifest)
    const pulled = new Map<SyncCategoryId, readonly SyncWireItem[]>()
    for (const category of categories) {
      const row = manifest.categories.find(entry => entry.category === category)
      if (row === undefined || row.items.length === 0) continue
      const ids = row.items.map(item => item.id)
      const value = await this.invoke<SyncPullValue>(pair, 'syncPull', { category, ids })
      pulled.set(category, value.items)
    }
    const secret = this.deps.store.secretFor(deviceId)
    let applied = 0
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
      for (const [category, items] of pulled) {
        for (const item of items) {
          if (category === 'provider-keys' && !state.withKeys) continue
          let value: unknown
          if (item.sealed !== undefined) {
            if (secret === undefined) continue
            try { value = this.openSealedWithGrace(deviceId, secret.sealKey, category, item.id, item.sealed) } catch { continue }
          } else {
            value = item.value
          }
          if (item.deleted !== true) {
            try {
              value = decodeFromPeer(category, asJson(value), this.targetVersion(state.peerCompat, category))
            } catch (error) {
              this.quarantine(document, state, deviceId, category, item, value, `decode failed: ${messageOf(error)}`)
              continue
            }
            const invalid = validateCategoryValue(category, value)
            if (invalid !== undefined) {
              this.quarantine(document, state, deviceId, category, item, value, invalid)
              continue
            }
          }
          try {
            await this.applyBaselineItem(document, state, deviceId, category, item, value)
            applied += 1
          } catch (cause) {
            this.log(document, 'warn', `setup adopt failed ${category}:${item.id}: ${messageOf(cause)}`, {
              pairId: deviceId, category, itemId: item.id, action: 'blocked', reason: 'error',
            })
          }
        }
      }
      this.touchLastSync(state)
    })
    return applied
  }

  /** Apply one incoming item as the new baseline, never as a conflict. */
  private async applyBaselineItem(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    value: unknown,
  ): Promise<void> {
    const key = itemKey(category, incoming.id)
    const stored = state.items[key]
    if (incoming.deleted === true) {
      if (stored?.deleted !== true) await this.deleteValue(category, incoming.id)
      const merged = mergeVectors(stored?.vector ?? {}, incoming.vector)
      state.items[key] = {
        hash: incoming.hash,
        vector: merged,
        baseHash: incoming.hash,
        baseVector: merged,
        deleted: true,
        updatedAt: this.now(),
      }
    } else {
      await this.applyValue(category, incoming.id, value, state, stored?.peerValue)
      const settled = await this.settledAfterApply(category, incoming.id, incoming.hash)
      const merged = mergeVectors(stored?.vector ?? {}, incoming.vector)
      state.items[key] = {
        hash: settled.hash,
        vector: merged,
        baseHash: settled.hash,
        baseVector: merged,
        updatedAt: this.now(),
        ...settled.after === undefined ? {} : { baseValue: settled.after },
        ...LEAF_MERGE_CATEGORIES.has(category)
          ? {
            peerHash: incoming.hash,
            peerValue: asJson(value),
            ...incoming.editedAt === undefined ? {} : { peerEditedAt: incoming.editedAt },
          }
          : {},
      }
    }
    state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
    state.pending = state.pending.filter(pending => !(pending.category === category && pending.itemId === incoming.id))
    this.log(document, 'info', `setup adopted ${category}:${incoming.id} from ${deviceId}`, {
      pairId: deviceId, category, itemId: incoming.id, action: 'applied',
    })
  }

  /** Pull then push every paired device. */
  async syncAll(): Promise<void> {
    await Promise.all(this.syncablePairs().map(pair =>
      this.serialize(pair.deviceId, async () => { await this.runPair(pair.deviceId) }).catch(() => {})))
  }

  /** Pull from every paired device. */
  async pullAll(): Promise<void> {
    await Promise.all(this.syncablePairs().map(pair =>
      this.serialize(pair.deviceId, async () => { await this.pullFrom(pair.deviceId).catch(() => {}) })))
  }

  /** Push to every paired device. */
  async pushAll(): Promise<void> {
    await Promise.all(this.syncablePairs().map(pair =>
      this.serialize(pair.deviceId, async () => { await this.pushTo(pair.deviceId).catch(() => {}) })))
  }

  // ── Run state ────────────────────────────────────────────────────────────

  private beginRun(deviceId: string): SyncRunState {
    const startedAt = this.now()
    this.cancelled.delete(deviceId)
    const run: SyncRunState = {
      runId: `${deviceId}:${String(startedAt)}`,
      deviceId,
      phase: 'manifest',
      index: 0,
      total: SYNC_CATEGORIES.length,
      applied: 0,
      pushed: 0,
      conflicted: 0,
      pending: 0,
      blocked: 0,
      startedAt,
      updatedAt: startedAt,
      deadline: startedAt + this.deadlineMs,
    }
    this.runs.set(deviceId, run)
    this.emit(run)
    return run
  }

  private updateRun(deviceId: string, patch: Partial<SyncRunState>): void {
    const run = this.runs.get(deviceId)
    if (run === undefined) return
    const next = { ...run, ...patch, updatedAt: this.now() }
    this.runs.set(deviceId, next)
    this.emit(next)
  }

  private emit(run: SyncRunState): void {
    try { this.progressSink?.(run) } catch { /* a bad observer must not stop a run */ }
  }

  private stopReason(deviceId: string): 'cancel' | 'deadline' | undefined {
    const run = this.runs.get(deviceId)
    if (run === undefined) return undefined
    if (this.cancelled.has(deviceId)) return 'cancel'
    if (this.now() > run.deadline) return 'deadline'
    return undefined
  }

  private finishRun(deviceId: string, phase: SyncRunPhase, error?: string): void {
    const run = this.runs.get(deviceId)
    if (run === undefined) return
    this.updateRun(deviceId, { phase, ...error === undefined ? {} : { lastError: error } })
    const final = this.runs.get(deviceId) as SyncRunState
    this.reports.set(deviceId, {
      deviceId,
      runId: final.runId,
      startedAt: final.startedAt,
      finishedAt: this.now(),
      phase,
      applied: final.applied,
      pushed: final.pushed,
      conflicted: final.conflicted,
      pending: final.pending,
      blocked: final.blocked,
      ...error === undefined ? {} : { lastError: error },
    })
  }

  /** One complete pull+push pass for a pair, wrapped in a progress run. */
  private async runPair(deviceId: string): Promise<void> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return
    // Every caller goes through `serialize`, so no two runPair calls for one
    // pair overlap. Do not skip an explicit sync because a scheduled run is
    // still finishing: this call is queued behind it and must run.
    this.beginRun(deviceId)
    try {
      // Existing blocking rows (including legacy first-contact and both-edited
      // rows) are settled under the current rules before anything else, so a
      // load never leaves the operator a decision this release would not ask.
      await this.autoResolveConflicts(deviceId)
      // Deliver any decision made while the peer was offline before pulling:
      // the peer then never sees the stale conflict at all.
      await this.flushResolutions(deviceId).catch(() => {})
      // Deliver a queued first-sync decision before the ordinary pass so the
      // baseline is established before any first-contact difference is judged.
      await this.flushSetupPending(deviceId)
      // Deliver policy changes saved while the peer was offline before pulling,
      // so the peer's modes match this side's before any category is judged.
      await this.flushPolicyPending(deviceId)
      await this.pullFrom(deviceId)
      await this.pushTo(deviceId)
      // A cancel that landed between categories already settled the run; never
      // overwrite that terminal phase with `done`.
      if (this.cancelled.has(deviceId)) {
        this.finishRun(deviceId, 'cancelled')
        return
      }
      const categoryErrors = this.runs.get(deviceId)?.categoryErrors
      if (categoryErrors !== undefined && Object.keys(categoryErrors).length > 0) {
        this.finishRun(deviceId, 'error', `categories failed: ${Object.keys(categoryErrors).join(', ')}`)
      } else {
        this.finishRun(deviceId, 'done')
      }
    } catch (error) {
      const message = messageOf(error)
      if (!this.shouldLogFailure(`run:${deviceId}:${isAuthFailure(message) ? 'auth' : message}`)) {
        this.finishRun(deviceId, 'error', message)
        return
      }
      // A rejected credential (the other device's pairing is stale, or the old
      // harness predates the current token) is not a transient network fault:
      // say once that a re-pair is needed instead of emitting an incident every
      // tick. The pair is retried normally; only the log row is throttled.
      this.logOnly(isAuthFailure(message) ? 'warn' : 'error', isAuthFailure(message)
        ? `sync ${deviceId} failed: ${message} — the device rejected this server's credentials; re-pair it (further identical failures are not logged for 1h)`
        : `sync ${deviceId} failed: ${message}`)
      // A peer with Remote connection OFF refuses the call; record its modes
      // as all-off so the matrix renders `blocked: peer off` instead of
      // leaving stale directions that look live.
      if (/Remote connection is off/i.test(message)) {
        await this.state.transact((document) => {
          const state = ensurePair(document, deviceId)
          state.peerModes = { ...defaultModes() }
          state.peerModesAt = this.now()
        }).catch(() => {})
      }
      this.finishRun(deviceId, 'error', message)
    }
  }

  // ── Peer methods (called by PeerService after bearer auth) ───────────────

  /**
   * Serve `syncManifest`: hashes/vectors per category (never values).
   *
   * The scan is committed before the manifest is answered. A detached scan used
   * to advertise item vectors that were never persisted, so a peer's immediate
   * `syncPull` found no metadata and the first contact silently received
   * nothing. Persisting here keeps the manifest and the pull in agreement.
   */
  async serveManifest(callerDeviceId: string): Promise<SyncManifest> {
    this.assertWireCompatible(callerDeviceId)
    await this.state.transact(async (snapshot) => {
      const pairState = ensurePair(snapshot, callerDeviceId)
      await this.scanLocal(snapshot, pairState)
    })
    const document = this.state.load()
    const state = ensurePair(document, callerDeviceId)
    const categories: SyncManifestCategory[] = []
    for (const category of SYNC_CATEGORIES) {
      if (category === 'provider-keys' && !state.withKeys) continue
      const items: SyncManifestItem[] = []
      for (const [key, meta] of Object.entries(state.items)) {
        const parsed = splitKey(key)
        if (parsed === undefined || parsed.category !== category) continue
        if (category === 'permissions' && parsed.itemId === 'grants' && state.withGrants !== true) continue
        if (document.pins[key] === true) continue
        items.push({
          id: parsed.itemId,
          hash: meta.hash,
          vector: meta.vector,
          ...meta.deleted === true ? { deleted: true } : {},
        })
      }
      categories.push({ category, mode: state.modes[category], items })
    }
    return {
      deviceId: document.deviceId,
      categories,
      compat: localCompatDescriptor(),
      ...state.setupPending === undefined && state.setupComplete === true ? {} : { setupPending: state.setupPending !== undefined },
    }
  }

  /** Serve `syncPull`: values for requested ids, encrypted for key material. */
  async servePull(callerDeviceId: string, request: SyncPullRequest): Promise<SyncPullValue> {
    this.assertWireCompatible(callerDeviceId)
    const category = request.category
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    const callerCompat = normalizeCompatDescriptor(request.compat)
    if (callerCompat !== undefined) await this.recordCompat(callerDeviceId, callerCompat)
    const document = this.state.load()
    const state = ensurePair(document, callerDeviceId)
    if (this.categoryPauseReason(callerDeviceId, category) !== undefined) return { category, items: [] }
    if (state.modes[category] !== 'send' && state.modes[category] !== 'both') {
      return { category, items: [] }
    }
    if (category === 'provider-keys' && !state.withKeys) return { category, items: [] }
    if (category === 'permissions' && !state.withGrants && request.ids.includes('grants')) {
      return { category, items: [] }
    }
    const secret = this.deps.store.secretFor(callerDeviceId)
    if (secret === undefined) throw new Error('caller is not paired')
    const items: SyncWireItem[] = []
    const peerVersion = this.targetVersion(state.peerCompat, category)
    for (const id of request.ids.slice(0, 500)) {
      if (!isSyncId(id)) continue
      // Reference items are provider-keys v2; a v1 peer would try to store a
      // string as a record and fail, so never send them to it.
      if (category === 'provider-keys' && referenceOfItem(id) !== undefined && peerVersion < 2) continue
      const key = itemKey(category, id)
      if (document.pins[key] === true) continue
      const meta = state.items[key]
      if (meta === undefined) continue
      if (meta.deleted === true) {
        items.push({
          id, hash: meta.hash, vector: meta.vector, deleted: true,
          ...meta.editedAt === undefined ? {} : { editedAt: meta.editedAt },
        })
        continue
      }
      const value = await this.readValue(category, id, state)
      if (value === undefined) continue
      const edited = meta.editedAt === undefined ? {} : { editedAt: meta.editedAt }
      if (category === 'provider-keys') {
        const sealed = this.sealValue(
          secret.sealKey, category, id, encodeForPeer(category, asJson(value), peerVersion),
        )
        items.push({ id, hash: meta.hash, vector: meta.vector, sealed, ...edited })
      } else {
        items.push({ id, hash: meta.hash, vector: meta.vector, value: encodeForPeer(category, asJson(value), peerVersion), ...edited })
      }
    }
    return { category, items }
  }

  /** Serve `syncPush`: merge incoming items and answer one outcome per id. */
  async servePush(callerDeviceId: string, request: SyncPushRequest): Promise<SyncPushValue> {
    this.assertWireCompatible(callerDeviceId)
    const category = request.category
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    const callerCompat = normalizeCompatDescriptor(request.compat)
    if (callerCompat !== undefined) await this.recordCompat(callerDeviceId, callerCompat)
    const secret = this.deps.store.secretFor(callerDeviceId)
    const results: SyncPushResult[] = []
    const baseline = request.baseline === true
    if (this.categoryPauseReason(callerDeviceId, category) !== undefined) {
      for (const item of request.items.slice(0, 500)) results.push({ id: item.id, outcome: 'ignored' })
      return { category, results }
    }
    await this.state.transact(async (document) => {
      const state = ensurePair(document, callerDeviceId)
      // Stamp any local edit before merging: a UI write may not have reached
      // the pair metadata yet, and an unstamped edit would look like "local at
      // base" and be silently overwritten by the caller's copy.
      await this.scanLocal(document, state)
      if (!baseline && state.modes[category] !== 'receive' && state.modes[category] !== 'both') {
        for (const item of request.items.slice(0, 500)) results.push({ id: item.id, outcome: 'ignored' })
        return
      }
      await this.scanLocal(document, state)
      for (const incoming of request.items.slice(0, 500)) {
        if (!isSyncId(incoming.id)) continue
        if (category === 'permissions' && incoming.id === 'grants' && state.withGrants !== true) {
          results.push({ id: incoming.id, outcome: 'blocked', reason: 'grants-off' })
          continue
        }
        let value: unknown
        if (incoming.sealed !== undefined) {
          if (category !== 'provider-keys' || !state.withKeys || secret === undefined) {
            results.push({ id: incoming.id, outcome: 'ignored' })
            continue
          }
          try {
            value = this.openSealedWithGrace(callerDeviceId, secret.sealKey, category, incoming.id, incoming.sealed)
          } catch {
            results.push({ id: incoming.id, outcome: 'error' })
            continue
          }
        } else {
          value = incoming.value
        }
        if (incoming.deleted !== true) {
          try {
            value = decodeFromPeer(category, asJson(value), this.targetVersion(state.peerCompat, category))
          } catch (error) {
            this.quarantine(document, state, callerDeviceId, category, incoming, value, `decode failed: ${messageOf(error)}`)
            results.push({ id: incoming.id, outcome: 'blocked', reason: 'error' })
            continue
          }
          const invalid = validateCategoryValue(category, value)
          if (invalid !== undefined) {
            this.quarantine(document, state, callerDeviceId, category, incoming, value, invalid)
            results.push({ id: incoming.id, outcome: 'blocked', reason: 'error' })
            continue
          }
        }
        if (baseline) {
          if (category === 'provider-keys' && !state.withKeys) {
            results.push({ id: incoming.id, outcome: 'blocked', reason: 'keys-off' })
            continue
          }
          const blocked = incoming.deleted === true ? undefined : this.blockReasonFor(category, value)
          if (blocked !== undefined) {
            results.push({ id: incoming.id, outcome: 'blocked', reason: blocked })
            continue
          }
          try {
            await this.applyBaselineItem(document, state, callerDeviceId, category, incoming, value)
            const meta = state.items[itemKey(category, incoming.id)]
            results.push({ id: incoming.id, outcome: 'applied', ...meta === undefined ? {} : { vector: meta.vector, hash: meta.hash } })
          } catch {
            results.push({ id: incoming.id, outcome: 'error' })
          }
          continue
        }
        const outcome = await this.receiveItem(document, state, callerDeviceId, category, incoming, value)
        const meta = state.items[itemKey(category, incoming.id)]
        if (outcome === 'blocked') {
          const reason = this.blockReasonFor(category, value)
          results.push({ id: incoming.id, outcome: 'blocked', ...reason === undefined ? {} : { reason } })
          continue
        }
        results.push({
          id: incoming.id,
          outcome,
          ...meta === undefined ? {} : { vector: meta.vector, hash: meta.hash },
          ...outcome === 'conflict' ? { theirs: asJson(await this.readValue(category, incoming.id, state)) } : {},
        })
      }
      this.touchLastSync(state)
    })
    return { category, results }
  }

  /**
   * Serve `syncResolve`: apply one shared conflict decision from the peer.
   * The decision clears the matching conflict (even one this side never saw)
   * and prevents that exact conflict from being opened afterwards.
   */
  async serveResolve(callerDeviceId: string, resolution: SyncResolution): Promise<SyncResolveValue> {
    if (this.pairOf(callerDeviceId) === undefined) throw new Error('caller is not paired')
    this.assertWireCompatible(callerDeviceId)
    if (resolution === null || typeof resolution !== 'object') throw new Error('resolution must be an object')
    if (typeof resolution.conflictId !== 'string' || resolution.conflictId.length === 0 || resolution.conflictId.length > 2048) {
      throw new Error('resolution needs a bounded conflict id')
    }
    const category = resolution.category
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    await this.state.transact(async (document) => {
      const state = ensurePair(document, callerDeviceId)
      let value: unknown
      if (resolution.sealed !== undefined) {
        const secret = this.deps.store.secretFor(callerDeviceId)
        if (secret !== undefined) {
          const keys = this.deps.store.sealKeysForOpening?.(callerDeviceId) ?? [secret.sealKey]
          for (const key of keys) {
            try {
              value = this.openSealed(key, category, resolution.itemId, resolution.sealed)
              break
            } catch {
              // try the next grace key
            }
          }
        }
      } else {
        value = resolution.value
      }
      if (value !== undefined) {
        try {
          value = decodeFromPeer(category, asJson(value), this.targetVersion(state.peerCompat, category))
        } catch (error) {
          this.quarantine(document, state, callerDeviceId, category, {
            id: resolution.itemId, hash: resolution.hash, vector: resolution.vector,
          }, value, `decode failed: ${messageOf(error)}`)
          value = undefined
        }
        if (value !== undefined) {
          const invalid = validateCategoryValue(category, value)
          if (invalid !== undefined) {
            this.quarantine(document, state, callerDeviceId, category, {
              id: resolution.itemId, hash: resolution.hash, vector: resolution.vector,
            }, value, invalid)
            value = undefined
          }
        }
      }
      await this.applyIncomingResolution(document, state, callerDeviceId, resolution, value)
    })
    return { ok: true }
  }

  /**
   * Apply one resolution, with a deterministic tie-break when both devices
   * decided independently: the later `decidedAt` wins and the greater device
   * id breaks a tie. The loser applies the winner silently, never a conflict.
   */
  private async applyIncomingResolution(
    document: SyncStateDocument,
    state: SyncPairState,
    peerId: string,
    resolution: SyncResolution,
    value: unknown,
  ): Promise<void> {
    const id = resolution.conflictId
    const existing = state.resolved?.[id]
    if (existing !== undefined && existing.hash === resolution.hash) {
      // Same decision on both sides; only clear the mirror row.
      state.conflicts = state.conflicts.filter(conflict => conflict.id !== id)
      return
    }
    let apply = true
    if (existing !== undefined) {
      const incomingWins = resolution.decidedAt !== existing.decidedAt
        ? resolution.decidedAt > existing.decidedAt
        : resolution.decidedBy > existing.decidedBy
      const used = incomingWins ? resolution.decidedBy : existing.decidedBy
      this.log(document, 'info', `decided on ${existing.decidedBy} and ${resolution.decidedBy}; used ${used}'s choice`, {
        pairId: peerId, category: resolution.category, itemId: resolution.itemId, action: 'resolved', reason: 'tie-break',
      })
      apply = incomingWins
      if (!apply) {
        state.conflicts = state.conflicts.filter(conflict => conflict.id !== id)
        return
      }
    }
    const key = itemKey(resolution.category, resolution.itemId)
    if (value !== undefined && this.blockReasonFor(resolution.category, value) === undefined) {
      await this.applyValue(resolution.category, resolution.itemId, value, state)
      const hash = this.hashOf(resolution.category, value)
      state.items[key] = {
        hash,
        vector: resolution.vector,
        baseHash: hash,
        baseVector: resolution.vector,
        updatedAt: this.now(),
      }
    } else {
      // No value (e.g. key material the receiver may not store): still adopt
      // the dominating vector so the item never reopens as a conflict.
      const stored = state.items[key]
      if (stored !== undefined) {
        state.items[key] = { ...stored, vector: mergeVectors(stored.vector, resolution.vector), updatedAt: this.now() }
      }
    }
    state.conflicts = state.conflicts.filter(conflict => conflict.id !== id)
    if (state.resolved === undefined) state.resolved = {}
    state.resolved[id] = {
      conflictId: id,
      category: resolution.category,
      itemId: resolution.itemId,
      hash: resolution.hash,
      vector: resolution.vector,
      decidedAt: resolution.decidedAt,
      decidedBy: resolution.decidedBy,
      at: this.now(),
    }
    this.boundResolutions(state)
    this.log(document, 'info', `resolution ${resolution.category}:${resolution.itemId} from ${resolution.decidedBy}`, {
      pairId: peerId, category: resolution.category, itemId: resolution.itemId, action: 'resolved', reason: 'peer',
    })
  }

  /** Deliver queued resolutions; stop on the first failure so the rest retry. */
  private async flushResolutions(deviceId: string): Promise<void> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return
    const pending = this.state.load().pairs[deviceId]?.pendingResolutions
    if (pending === undefined || pending.length === 0) return
    for (const resolution of pending) {
      try {
        await this.invoke<SyncResolveValue>(pair, 'syncResolve', resolution)
      } catch {
        return
      }
      await this.state.transact((document) => {
        const state = ensurePair(document, deviceId)
        state.pendingResolutions = (state.pendingResolutions ?? []).filter(entry =>
          !(entry.conflictId === resolution.conflictId
            && entry.decidedAt === resolution.decidedAt
            && entry.decidedBy === resolution.decidedBy))
      })
    }
  }

  // ── Pull / push ──────────────────────────────────────────────────────────

  /** Pull one pair's newer items. */
  async pullFrom(deviceId: string): Promise<void> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return
    if (this.wireIncompatible(deviceId)) {
      this.logOnly('warn', `sync ${deviceId} paused: incompatible sync protocol`)
      return
    }
    if (this.state.load().pairs[deviceId] === undefined) return
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
    })
    if (this.stopReason(deviceId) !== undefined) return this.abortRun(deviceId)
    const local = this.state.load().pairs[deviceId]
    if (local === undefined) return
    this.updateRun(deviceId, { phase: 'manifest' })
    const manifest = await this.invoke<SyncManifest>(pair, 'syncManifest', undefined)
    await this.recordPeerModes(deviceId, manifest)
    // The peer is still mid-baseline (it won the first-sync decision). Pulling
    // its ordinary values now would adopt a value that predates the baseline,
    // so wait until it reports the direction done. The winner itself is never
    // gated: it pulls to adopt.
    const localSetupPending = local?.setupPending
    if (manifest.setupPending === true && localSetupPending === undefined) {
      // The peer announced it is mid-baseline. Wait for it, but never forever:
      // a winner that crashed or can no longer complete must not park ordinary
      // sync indefinitely. After the bounded wait, proceed with a normal pull
      // and record why (the peer will converge once its baseline recovers).
      const decidedAt = local?.setupDecision?.decidedAt
      const waitedMs = typeof decidedAt === 'number' ? this.now() - decidedAt : 0
      if (waitedMs < SETUP_PENDING_TIMEOUT_MS) {
        this.logOnly('info', `sync ${deviceId}: waiting for its first-sync baseline`)
        await this.state.transact((document) => {
          const state = ensurePair(document, deviceId)
          this.touchLastSync(state)
        })
        return
      }
      this.logOnly('warn', `sync ${deviceId}: first-sync baseline still pending after ${String(Math.round(waitedMs / 60_000))}m; falling back to normal sync`)
    }
    const counts = emptyCounts()
    let index = 0
    for (const row of manifest.categories) {
      index += 1
      const stop = this.stopReason(deviceId)
      if (stop !== undefined) { this.abortRun(deviceId, stop); break }
      this.updateRun(deviceId, { phase: 'pull', category: row.category, index })
      if (this.categoryPauseReason(deviceId, row.category) !== undefined) continue
      const mode = this.state.load().pairs[deviceId]?.modes[row.category] ?? 'off'
      if (mode !== 'receive' && mode !== 'both') continue
      if (row.mode !== 'send' && row.mode !== 'both') continue
      if (row.category === 'provider-keys' && !local.withKeys) continue
      // One-way (peer sends, this device only receives): the sender is
      // authoritative, so a local edit never blocks adopting the sender value.
      const oneWayIn = mode === 'receive' && row.mode === 'send'
      const localState = this.state.load().pairs[deviceId] ?? emptyPair()
      const wanted = row.items.filter((item) => {
        const meta = localState.items[itemKey(row.category, item.id)]
        if (meta === undefined) return true
        const sameContent = meta.hash === item.hash && (meta.deleted === true) === (item.deleted === true)
        if (oneWayIn) return !sameContent
        const order = compareVectors(meta.vector, item.vector)
        // Even if our vector looks newer, when this side is still at the common
        // base and the peer has a different value, the peer's edit is the one
        // that must land. (Vectors can be equal/concurrent after a heal.)
        const localAtBase = meta.baseHash !== undefined && meta.legacyBaseline !== true && meta.hash === meta.baseHash
        if (localAtBase && !sameContent) return true
        // A leaf-merged peer can hold a value with the same vector but extra
        // leaves (its own edit folded into ours). Content is the only proof of
        // agreement there, so an equal-vector difference still needs a pull.
        if (order === 'equal' && !sameContent && LEAF_MERGE_CATEGORIES.has(row.category)) return true
        if (order === 'after' || order === 'equal') return false
        // Same content still needs a pull when the vectors differ: receiving it
        // merges the vectors and prevents a later concurrent-conflict false
        // positive on the next real edit.
        if (sameContent) return true
        return order === 'before' || order === 'concurrent'
      }).map(item => item.id)
      if (wanted.length === 0) continue
      try {
        const pulled = await this.invoke<SyncPullValue>(pair, 'syncPull', {
          category: row.category, ids: wanted, compat: localCompatDescriptor(),
        })
        const pass = await this.ingest(deviceId, row.category, pulled.items)
        counts.applied += pass.applied
        counts.conflicted += pass.conflicted
        counts.pending += pass.pending
        counts.blocked += pass.blocked
        this.bumpCounts(deviceId, pass)
      } catch (cause) {
        // One failed category must not strand the run: record its error, keep
        // going, and let the run settle as an error with the failing categories.
        this.recordCategoryError(deviceId, row.category, messageOf(cause))
      }
    }
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      this.touchLastSync(state)
    })
  }

  /** Push this device's newer items to one pair. */
  async pushTo(deviceId: string, options: { readonly baselineCategories?: readonly SyncCategoryId[] } = {}): Promise<void> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return
    if (this.wireIncompatible(deviceId)) {
      this.logOnly('warn', `sync ${deviceId} paused: incompatible sync protocol`)
      return
    }
    const baselineCategories = new Set(options.baselineCategories ?? [])
    const snapshot = await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
      return { state: structuredClone(state), pins: { ...document.pins } }
    })
    if (this.stopReason(deviceId) !== undefined) return this.abortRun(deviceId)
    this.updateRun(deviceId, { phase: 'manifest' })
    const manifest = await this.invoke<SyncManifest>(pair, 'syncManifest', undefined)
    await this.recordPeerModes(deviceId, manifest)
    const peerCompat = this.state.load().pairs[deviceId]?.peerCompat
    let index = 0
    for (const row of manifest.categories) {
      index += 1
      const stop = this.stopReason(deviceId)
      if (stop !== undefined) { this.abortRun(deviceId, stop); break }
      this.updateRun(deviceId, { phase: 'push', category: row.category, index })
      if (this.categoryPauseReason(deviceId, row.category) !== undefined) continue
      const state = snapshot.state
      const baseline = baselineCategories.has(row.category)
      const mode = state.modes[row.category]
      if (!baseline && mode !== 'send' && mode !== 'both') continue
      if (!baseline && row.mode !== 'receive' && row.mode !== 'both') continue
      if (row.category === 'provider-keys' && !state.withKeys) continue
      // One-way (this device sends, peer only receives): the sender is
      // authoritative. Never skip a push because the receiver's vector looks
      // newer — the receiver's value is not an authority on this category.
      const oneWayOut = mode === 'send' && row.mode === 'receive'
      const remote = new Map(row.items.map(item => [item.id, item]))
      const outgoing: SyncWireItem[] = []
      for (const [key, meta] of Object.entries(state.items)) {
        const parsed = splitKey(key)
        if (parsed === undefined || parsed.category !== row.category) continue
        if (snapshot.pins[key] === true) continue
        if (row.category === 'permissions' && parsed.itemId === 'grants' && !state.withGrants) continue
        if (row.category === 'provider-keys' && referenceOfItem(parsed.itemId) !== undefined
          && this.targetVersion(peerCompat, row.category) < 2) continue
        const peerItem = remote.get(parsed.itemId)
        if (!baseline && !oneWayOut && peerItem !== undefined) {
          const order = compareVectors(meta.vector, peerItem.vector)
          const sameContent = peerItem.hash === meta.hash && (peerItem.deleted === true) === (meta.deleted === true)
          // Peer is causally newer: pull will bring that value, do not push ours
          // — unless this device holds a leaf-merged edit the peer's value does
          // not contain. The peer's advance may be a relabeled observation of
          // our own earlier push, not the merged value B just built; skipping
          // would drop that leaf on this side permanently. Leaf categories push
          // their local edit and let the receiver merge per leaf.
          if (order === 'before') {
            // ...or the peer is merely holding the last agreed value: an
            // advanced counter over unchanged content is a re-publish, not an
            // edit, so pushing our newer edit is exactly what should happen.
            const peerAtBase = meta.baseHash !== undefined && peerItem.hash === meta.baseHash
            const leafContentDiffers = LEAF_MERGE_CATEGORIES.has(row.category) && !sameContent
            if (!peerAtBase && !leafContentDiffers) continue
          }
          // Same content already, and our observation is not newer: nothing to
          // send. An equal vector with different content still has to travel so
          // the receiver can settle it against its base.
          if (order === 'equal' && sameContent) continue
        }
        const item: SyncWireItem = {
          id: parsed.itemId,
          hash: meta.hash,
          vector: meta.vector,
          ...meta.deleted === true ? { deleted: true } : {},
          ...meta.editedAt === undefined ? {} : { editedAt: meta.editedAt },
        }
        if (meta.deleted !== true) {
          const value = await this.readValue(row.category, parsed.itemId, state)
          if (value === undefined) continue
          const encoded = encodeForPeer(row.category, asJson(value), this.targetVersion(peerCompat, row.category))
          if (row.category === 'provider-keys') {
            const secret = this.deps.store.secretFor(deviceId)
            if (secret === undefined) continue
            outgoing.push({ ...item, sealed: this.sealValue(secret.sealKey, row.category, parsed.itemId, encoded) })
            continue
          }
          outgoing.push({ ...item, value: encoded })
          continue
        }
        outgoing.push(item)
      }
      if (outgoing.length === 0) continue
      try {
        const pushed = await this.invoke<SyncPushValue>(pair, 'syncPush', {
          category: row.category,
          items: outgoing,
          compat: localCompatDescriptor(),
          ...baseline ? { baseline: true } : {},
        })
        const pass = await this.applyPushResults(deviceId, row.category, outgoing, pushed.results)
        this.bumpCounts(deviceId, pass)
      } catch (cause) {
        this.recordCategoryError(deviceId, row.category, messageOf(cause))
      }
    }
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      this.touchLastSync(state)
    })
  }

  /** Record one category's failure on the live run without aborting the pass. */
  private recordCategoryError(deviceId: string, category: SyncCategoryId, error: string): void {
    const run = this.runs.get(deviceId)
    if (run === undefined) return
    this.updateRun(deviceId, {
      categoryErrors: { ...(run.categoryErrors ?? {}), [category]: error },
      lastError: error,
    })
    this.logOnly('warn', `sync ${deviceId} ${category} failed: ${error}`)
  }

  private bumpCounts(deviceId: string, pass: PassCounts): void {
    const run = this.runs.get(deviceId)
    if (run === undefined) return
    this.updateRun(deviceId, {
      applied: run.applied + pass.applied,
      pushed: run.pushed + pass.pushed,
      conflicted: run.conflicted + pass.conflicted,
      pending: run.pending + pass.pending,
      blocked: run.blocked + pass.blocked,
    })
  }

  /** Stop a run at a category boundary, recording why. */
  private abortRun(deviceId: string, reason: 'cancel' | 'deadline' = 'cancel'): void {
    const run = this.runs.get(deviceId)
    if (run === undefined) return
    if (reason === 'deadline') {
      this.logOnly('warn', `sync ${deviceId} hit its overall deadline`)
      this.finishRun(deviceId, 'cancelled', 'deadline')
    } else {
      this.logOnly('info', `sync ${deviceId} cancelled`)
      this.finishRun(deviceId, 'cancelled')
    }
  }

  private async recordCompat(deviceId: string, compat: SyncCompatDescriptor): Promise<void> {
    // The manifest is the authoritative descriptor each run; a request's copy
    // is only a durable fallback stored beside the pair entry. Do not add a
    // sync-state write here: the manifest transaction already records it.
    const known = this.pairOf(deviceId)?.peerCompat
    if (known !== undefined && sameCompat(known, compat)) return
    await this.deps.store.recordPeerCompat(deviceId, compat)
  }

  private async recordPeerModes(deviceId: string, manifest: SyncManifest): Promise<void> {
    const compat = normalizeCompatDescriptor(manifest.compat)
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      const modes = { ...defaultModes() }
      for (const row of manifest.categories) modes[row.category] = row.mode
      const modesChanged = state.peerModes === undefined
        || SYNC_CATEGORIES.some(category => (state.peerModes?.[category] ?? 'off') !== modes[category])
      const compatChanged = (state.peerCompat === undefined) !== (compat === undefined)
        || (compat !== undefined && state.peerCompat !== undefined && !sameCompat(state.peerCompat, compat))
      if (!modesChanged && !compatChanged) return
      state.peerModes = modes
      state.peerModesAt = this.now()
      if (compat === undefined) Reflect.deleteProperty(state, 'peerCompat')
      else state.peerCompat = compat
    })
    if (compat !== undefined) {
      const known = this.pairOf(deviceId)?.peerCompat
      if (known === undefined || !sameCompat(known, compat)) await this.deps.store.recordPeerCompat(deviceId, compat)
    }
  }

  /**
   * Record "last synced" without forcing a state write on every silent run.
   * The UI only needs a coarse freshness stamp; writing it every few seconds
   * churned the state file for no user-visible benefit.
   */
  private touchLastSync(state: SyncPairState): void {
    if (state.lastSyncAt !== undefined && this.now() - state.lastSyncAt < 30_000) return
    state.lastSyncAt = this.now()
  }

  private async ingest(deviceId: string, category: SyncCategoryId, items: readonly SyncWireItem[]): Promise<PassCounts> {
    const secret = this.deps.store.secretFor(deviceId)
    const counts = emptyCounts()
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
      for (const item of items) {
        let value: unknown
        if (item.sealed !== undefined) {
          if (category !== 'provider-keys' || !state.withKeys || secret === undefined) continue
          try {
            value = this.openSealedWithGrace(deviceId, secret.sealKey, category, item.id, item.sealed)
          } catch {
            this.log(document, 'warn', `refused sealed ${category}:${item.id}`, { pairId: deviceId, category, itemId: item.id, action: 'blocked', reason: 'sealed' })
            counts.blocked += 1
            continue
          }
        } else {
          value = item.value
        }
        if (item.deleted === true) {
          const deletedOutcome = await this.receiveItem(document, state, deviceId, category, item, value)
          this.countOutcome(counts, deletedOutcome)
          continue
        }
        try {
          value = decodeFromPeer(category, asJson(value), this.targetVersion(state.peerCompat, category))
        } catch (error) {
          this.quarantine(document, state, deviceId, category, item, value, `decode failed: ${messageOf(error)}`)
          counts.blocked += 1
          continue
        }
        const invalid = validateCategoryValue(category, value)
        if (invalid !== undefined) {
          this.quarantine(document, state, deviceId, category, item, value, invalid)
          counts.blocked += 1
          continue
        }
        const outcome = await this.receiveItem(document, state, deviceId, category, item, value)
        this.countOutcome(counts, outcome)
      }
    })
    return counts
  }

  private countOutcome(counts: PassCounts, outcome: ReceiveOutcome): void {
    if (outcome === 'applied') counts.applied += 1
    else if (outcome === 'conflict') counts.conflicted += 1
    else if (outcome === 'pending') counts.pending += 1
    else if (outcome === 'blocked') counts.blocked += 1
  }

  private async applyPushResults(
    deviceId: string,
    category: SyncCategoryId,
    outgoing: readonly SyncWireItem[],
    results: readonly SyncPushResult[],
  ): Promise<PassCounts> {
    const counts = emptyCounts()
    const mineValues = new Map<string, unknown>()
    if (category === 'provider-keys') {
      for (const item of outgoing) mineValues.set(item.id, await this.readValue(category, item.id))
    }
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      const byId = new Map(outgoing.map(item => [item.id, item]))
      for (const result of results) {
        const item = byId.get(result.id)
        if (item === undefined) continue
        const key = itemKey(category, result.id)
        const current = state.items[key]
        if (result.outcome === 'blocked') {
          counts.blocked += 1
          this.log(document, 'warn', `blocked ${category}:${result.id} on ${deviceId}: ${result.reason ?? 'refused'}`, {
            pairId: deviceId, category, itemId: result.id, action: 'blocked',
            ...result.reason === undefined ? {} : { reason: result.reason },
          })
          continue
        }
        if (result.outcome === 'conflict') {
          counts.conflicted += 1
          const mineValue = category === 'provider-keys' ? mineValues.get(result.id) : item.value
          const id = sharedConflictId(
            document.deviceId, deviceId, category, result.id,
            this.hashOf(category, mineValue), this.hashOf(category, result.theirs),
          )
          if (state.resolved?.[id] !== undefined) {
            state.conflicts = state.conflicts.filter(conflict => conflict.id !== id)
            continue
          }
          if (state.conflicts.some(conflict => conflict.id === id)) continue
          // One row per item: a newer conflict for the same item replaces a
          // stale row instead of stacking beside it.
          state.conflicts = state.conflicts.filter(conflict =>
            !(conflict.category === category && conflict.itemId === result.id))
          state.conflicts.push({
            id,
            category,
            itemId: result.id,
            deviceId,
            mine: asJson(mineValue),
            theirs: asJson(result.theirs),
            mineVector: current?.vector ?? item.vector,
            theirsVector: result.vector ?? item.vector,
            reason: current?.legacyBaseline === true ? 'first-contact' : 'both-edited',
            ...current?.baseHash === undefined ? {} : { baseHash: current.baseHash },
            diff: fieldDiff(
              this.normalized(category, mineValue),
              this.normalized(category, result.theirs),
            ),
            summary: conflictSummary(
              category,
              result.id,
              mineValue,
              result.theirs,
              fieldDiff(
                this.normalized(category, mineValue),
                this.normalized(category, result.theirs),
              ),
              this.pairOf(deviceId)?.name ?? 'peer',
            ),
            at: this.now(),
          })
          // Keep the receiver's vector so we do not immediately resend the same
          // losing edit; the conflict row is the only pending action.
          if (current === undefined) {
            state.items[key] = { hash: result.hash ?? item.hash, vector: result.vector ?? item.vector, updatedAt: this.now() }
          }
          continue
        }
        if (result.outcome === 'pending') { counts.pending += 1; continue }
        if (result.outcome === 'applied') {
          counts.pushed += 1
          state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === result.id))
        }
        if (result.vector !== undefined || result.hash !== undefined) {
          const meta = current ?? { hash: item.hash, vector: item.vector, updatedAt: this.now() }
          const sameContent = result.hash !== undefined && result.hash === item.hash
          // The receiver kept a *different* value on purpose (its edit won or
          // the item is pinned). Do not adopt the receiver's hash as ours: that
          // made the next scan look like a fresh local edit and ping-pong. The
          // next pull carries the receiver's value here instead.
          if ((result.outcome === 'ignored' || result.outcome === 'pinned') && result.hash !== undefined && !sameContent) {
            continue
          }
          const hash = result.hash ?? meta.hash
          const vector = result.vector === undefined ? meta.vector : mergeVectors(meta.vector, result.vector)
          // A receiver that leaf-merges may have stored a value that combines
          // our leaves with its own. Its hash is then *not* our value, so it
          // must not become this item's hash/base (that made the local value
          // look settled while the peer held an extra leaf). Keep our own base
          // and let the next pull/serve bring the merged value here.
          if (result.outcome === 'applied' && result.hash !== undefined && result.hash !== item.hash) {
            state.items[key] = { ...meta, vector, updatedAt: this.now() }
            continue
          }
          // A push-ack means the two sides agreed on this value: record it as
          // the new common base (and keep the peer's vector) so the next edit
          // on either side is a plain change, not a conflict.
          const agreed = result.outcome === 'applied' || sameContent
          state.items[key] = {
            ...meta,
            hash,
            vector,
            ...agreed ? { baseHash: hash, baseVector: vector } : {},
            updatedAt: this.now(),
          }
        }
      }
    })
    return counts
  }

  // ── Merge core ───────────────────────────────────────────────────────────

  private async receiveItem(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    value: unknown,
  ): Promise<ReceiveOutcome> {
    const key = itemKey(category, incoming.id)
    if (document.pins[key] === true) return 'pinned'
    let stored = state.items[key]
    const order = stored === undefined ? 'before' as const : compareVectors(stored.vector, incoming.vector)
    // ── One-way authority ────────────────────────────────────────────────
    // `send` makes this device the sole author of the category: a peer value or
    // deletion never lands. `receive` makes the peer the sole author: the
    // sender's value/deletion always wins, so the receiver ends exactly at the
    // sender's value and no conflict is ever opened (an earlier local edit is
    // simply overwritten, with the replaced value kept for Undo).
    const mode = state.modes[category]
    if (mode === 'send') return 'ignored'
    if (mode === 'receive') {
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      state.pending = state.pending.filter(pending => !(pending.category === category && pending.itemId === incoming.id))
      if (incoming.deleted === true) {
        if (stored === undefined || stored.deleted === true) return 'ignored'
        const result = await this.deleteValue(category, incoming.id)
        if (!result.deleted) {
          if (category === 'skills') document.pins[key] = true
          return 'ignored'
        }
        const merged = mergeVectors(stored.vector, incoming.vector)
        state.items[key] = {
          hash: this.hashOf(category, undefined), vector: merged,
          baseHash: this.hashOf(category, undefined), baseVector: merged,
          deleted: true, updatedAt: this.now(),
        }
        this.log(document, 'info', `applied deletion ${category}:${incoming.id} from ${deviceId} (one-way)`, {
          pairId: deviceId, category, itemId: incoming.id, action: 'applied',
        })
        return 'applied'
      }
      const blocked = this.blockReasonFor(category, value)
      if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
      const previous = await this.readValue(category, incoming.id, state)
      await this.applyValue(category, incoming.id, value, state, stored?.peerValue)
      const settled = await this.settledAfterApply(category, incoming.id, incoming.hash)
      const merged = mergeVectors(stored?.vector ?? {}, incoming.vector)
      const undoFields = previous === undefined ? {} : {
        previousValue: asJson(previous),
        previousAt: this.now(),
        previousHash: this.hashOf(category, previous),
      }
      state.items[key] = {
        ...stored === undefined ? {} : withoutDeleted(stored),
        hash: settled.hash,
        vector: merged,
        baseHash: settled.hash,
        baseVector: merged,
        updatedAt: this.now(),
        ...settled.after === undefined ? {} : { baseValue: settled.after },
        ...undoFields,
      }
      this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId} (one-way receiver)`, {
        pairId: deviceId, category, itemId: incoming.id, action: 'applied',
      })
      return 'applied'
    }
    if (incoming.deleted === true) {
      if (stored === undefined || stored.deleted === true) return 'ignored'
      if (order === 'after' || order === 'equal') return 'ignored'
      // A deletion supersedes an edit conflict: there is no peer value left to
      // keep, and the pending deletion is the operator's only decision.
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      if (state.autoApplyDeletions === true) {
        const result = await this.deleteValue(category, incoming.id)
        if (result.deleted) {
          state.items[key] = {
            hash: this.hashOf(category, undefined),
            vector: nextVector(document, mergeVectors(stored.vector, incoming.vector)),
            baseHash: this.hashOf(category, undefined),
            deleted: true,
            updatedAt: this.now(),
          }
          this.log(document, 'info', `auto-applied deletion ${category}:${incoming.id} from ${deviceId}`, {
            pairId: deviceId, category, itemId: incoming.id, action: 'applied',
          })
          return 'applied'
        }
      }
      const pendingId = conflictId(deviceId, category, incoming.id)
      if (state.pending.some(entry => entry.id === pendingId)) return 'pending'
      const reason = category === 'skills'
        ? (await this.deleteValue(category, incoming.id, true)).reason
        : undefined
      state.pending.push({
        ...pendingOf(deviceId, category, incoming.id, incoming.vector, this.now()),
        ...reason === undefined ? {} : { reason },
      })
      this.log(document, 'warn', `pending deletion ${category}:${incoming.id} from ${deviceId}`, {
        pairId: deviceId, category, itemId: incoming.id, action: 'pending',
        ...reason === undefined ? {} : { reason },
      })
      return 'pending'
    }
    // An invalid default route must never land, even when its vector looks old:
    // a broken default model would affect every new session on this device.
    if (category === 'default-model') {
      const early = this.blockReasonFor(category, value)
      if (early !== undefined) return this.refuse(document, state, deviceId, category, incoming, early)
    }
    if (category === 'roles' && stored !== undefined) {
      // A persona that stores `null` is an explicit "inherit". It is a real
      // value, but a concrete assignment must beat a *concurrent* inherit: the
      // two devices seeded the null independently and it is not a newer choice.
      // An inherit that is strictly newer (`before`) is an intentional clear
      // and does apply. This is what lets every persona assignment sync instead
      // of parking on a first-contact conflict and staying "inherit".
      const local = await this.readValue(category, incoming.id, state)
      const incomingIsNull = value === null
      const localIsNull = local === null
      if (incomingIsNull !== localIsNull) {
        const recent = stored.editedAt !== undefined && this.now() > stored.editedAt
          && this.now() - stored.editedAt <= LOCAL_EDIT_GRACE_MS
        if (incomingIsNull) {
          if (order !== 'before' || recent) {
            // Keep the concrete local assignment; it dominates a concurrent or
            // stale inherit.
            return 'ignored'
          }
          await this.applyValue(category, incoming.id, null, state)
          const merged = nextVector(document, mergeVectors(stored.vector, incoming.vector))
          state.items[key] = {
            ...withoutDeleted(stored), hash: incoming.hash, vector: merged,
            baseHash: incoming.hash, baseVector: merged, updatedAt: this.now(),
            previousValue: asJson(local), previousAt: this.now(), previousHash: this.hashOf(category, local),
          }
          this.log(document, 'info', `applied inherit ${category}:${incoming.id} from ${deviceId}`, {
            pairId: deviceId, category, itemId: incoming.id, action: 'applied',
          })
          return 'applied'
        }
        // Incoming concrete assignment vs a local explicit inherit.
        await this.applyValue(category, incoming.id, value, state)
        const merged = nextVector(document, mergeVectors(stored.vector, incoming.vector))
        state.items[key] = {
          hash: incoming.hash, vector: merged, baseHash: incoming.hash, baseVector: merged,
          updatedAt: this.now(), previousValue: asJson(local), previousAt: this.now(),
          previousHash: this.hashOf(category, local),
        }
        state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
        this.log(document, 'info', `assigned ${category}:${incoming.id} from ${deviceId}`, {
          pairId: deviceId, category, itemId: incoming.id, action: 'applied',
        })
        return 'applied'
      }
    }
    // ── Three-way decision against the stored common base ──────────────────
    //
    // After the initial setup the common ancestor is what decides, not the
    // vector shape. A conflict means *both* devices moved away from the base:
    // - this device still equals the base → adopt the peer, whatever the
    //   vectors look like (this is the "normal replicated setting" path);
    // - the peer still equals the base → keep this device's edit and let the
    //   next push carry it out;
    // - both moved away and differ → a genuine concurrent edit.
    // Vectors are only a causal tie-break when the base cannot order the two
    // sides (e.g. a legacy state without a base), never the sole reason.
    const baseHash = stored?.baseHash
    // A synthetic base (first observation, or a pre-2.6 legacy file) is not a
    // real common ancestor: keep the first-contact handshake for it.
    const hasCommonAncestor = stored !== undefined && baseHash !== undefined
      && stored.legacyBaseline !== true
      && !neverSynced(stored.vector, document.deviceId)
    const localAtBase = stored !== undefined && hasCommonAncestor && stored.hash === baseHash
    const remoteAtBase = hasCommonAncestor && incoming.hash === baseHash
    if (stored !== undefined && stored.hash !== incoming.hash) {
      // ── Unchanged re-publish never wins ──────────────────────────────────
      // An older peer can advance its counter without a real edit (its scan
      // compares its own projection, which may include a field this build
      // normalizes away, so it re-stamps the same content every tick). The
      // content — not the counter — decides: if the peer is publishing exactly
      // what it published last time and did not stamp a newer real edit, it
      // has nothing new, however far its vector advanced.
      const unchangedRepublish = stored.peerHash !== undefined && incoming.hash === stored.peerHash
        && (incoming.editedAt === undefined
          || (stored.peerEditedAt !== undefined && incoming.editedAt < stored.peerEditedAt))
      if (unchangedRepublish) {
        const vector = dominateVector(document, stored.vector, incoming.vector)
        state.items[key] = { ...stored, vector, updatedAt: this.now() }
        this.log(document, 'info', `kept local edit ${category}:${incoming.id} (${deviceId} re-published unchanged content)`, {
          pairId: deviceId, category, itemId: incoming.id, action: 'scan', reason: 'unchanged-republish',
        })
        return 'ignored'
      }
      // Record what the peer published now that it is not a stale re-publish.
      // `peerValue` lets a later apply tell a key the peer deleted from one its
      // release never understood.
      const previousPeerValue = stored.peerValue
      const peerNote = {
        peerHash: incoming.hash,
        ...incoming.editedAt === undefined ? {} : { peerEditedAt: incoming.editedAt },
        ...LEAF_MERGE_CATEGORIES.has(category) ? { peerValue: asJson(value) } : {},
      }
      state.items[key] = { ...stored, ...peerNote }
      stored = state.items[key] as NonNullable<typeof stored>
      if (localAtBase) {
        // A strictly older observation is not the peer's current value; keep
        // the agreed base rather than reverting to a stale in-flight write.
        if (order === 'after') return 'ignored'
        const blocked = this.blockReasonFor(category, value)
        if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
        const previous = await this.readValue(category, incoming.id, state)
        await this.applyValue(category, incoming.id, value, state, previousPeerValue)
        const settled = await this.settledAfterApply(category, incoming.id, incoming.hash)
        const merged = mergeVectors(stored.vector, incoming.vector)
        state.items[key] = {
          ...withoutDeleted(stored),
          hash: settled.hash,
          vector: merged,
          baseHash: settled.hash,
          baseVector: merged,
          updatedAt: this.now(),
          previousValue: asJson(previous),
          previousAt: this.now(),
          previousHash: this.hashOf(category, previous),
          ...settled.after === undefined ? {} : { baseValue: settled.after },
        }
        state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
        this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId} (local at base)`, {
          pairId: deviceId, category, itemId: incoming.id, action: 'applied',
        })
        return 'applied'
      }
      if (remoteAtBase && order !== 'before') {
        // The peer still holds the last agreed value and is not causally newer:
        // it has nothing new to say. Keep this device's edit and let it
        // dominate so the next push applies it. A peer that *is* causally newer
        // and carries the base value made a real revert (see the unchanged
        // re-publish guard above, which catches the counter-only case).
        const vector = dominateVector(document, stored.vector, incoming.vector)
        state.items[key] = { ...stored, vector, updatedAt: this.now() }
        this.log(document, 'info', `kept local edit ${category}:${incoming.id} (peer at base)`, {
          pairId: deviceId, category, itemId: incoming.id, action: 'scan', reason: 'local-wins',
        })
        return 'ignored'
      }
      if (hasCommonAncestor) {
        if (LEAF_MERGE_CATEGORIES.has(category) && stored.baseValue !== undefined) {
          return await this.receiveLeafMerge(document, state, deviceId, category, incoming, value, previousPeerValue)
        }
        // Both sides moved away from the base and differ. A vector that still
        // orders them (one side saw the other's edit) settles it silently.
        if (order === 'before') {
          const blocked = this.blockReasonFor(category, value)
          if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
          const previous = await this.readValue(category, incoming.id, state)
          await this.applyValue(category, incoming.id, value, state, previousPeerValue)
          const settled = await this.settledAfterApply(category, incoming.id, incoming.hash)
          const merged = mergeVectors(stored.vector, incoming.vector)
          state.items[key] = {
            ...withoutDeleted(stored),
            hash: settled.hash,
            vector: merged,
            baseHash: settled.hash,
            baseVector: merged,
            updatedAt: this.now(),
            previousValue: asJson(previous),
            previousAt: this.now(),
            previousHash: this.hashOf(category, previous),
            ...settled.after === undefined ? {} : { baseValue: settled.after },
          }
          state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
          this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId} (causally newer)`, {
            pairId: deviceId, category, itemId: incoming.id, action: 'applied',
          })
          return 'applied'
        }
        if (order === 'after') {
          // This device's edit already dominates the peer's observation.
          const vector = dominateVector(document, stored.vector, incoming.vector)
          state.items[key] = { ...stored, vector, updatedAt: this.now() }
          return 'ignored'
        }
        return await this.mergeConcurrent(document, state, deviceId, category, incoming, value, 'both-edited')
      }
    }
    if (order === 'after' || order === 'equal') return 'ignored'
    // Identical normalized content is already converged: merge the vectors
    // without asking the operator anything (this is what makes `pool`, model
    // order, and equivalent routes stop conflicting).
    if (stored !== undefined && stored.hash === incoming.hash) {
      const merged = observationVector(document, mergeVectors(stored.vector, incoming.vector))
      state.items[key] = { ...stored, vector: merged, baseHash: incoming.hash, baseVector: merged, updatedAt: this.now() }
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      return 'ignored'
    }
    if (stored === undefined) {
      const blocked = this.blockReasonFor(category, value)
      if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
      await this.applyValue(category, incoming.id, value, state)
      // A first observation still bumps our counter so the *sender* learns we
      // observed the value (the vector is the causal ack that makes a later
      // both-edited change distinguishable from first contact). The receiver's
      // entry never changes the origin's counter, and `sharedItemVector` keeps
      // this one vector identical across every pair state on this device.
      const settled = await this.settledAfterApply(category, incoming.id, incoming.hash)
      const merged = nextVector(document, mergeVectors({}, incoming.vector))
      state.items[key] = {
        hash: settled.hash,
        vector: merged,
        baseHash: settled.hash,
        baseVector: merged,
        updatedAt: this.now(),
        ...settled.after === undefined ? {} : { baseValue: settled.after },
        ...LEAF_MERGE_CATEGORIES.has(category)
          ? {
            peerHash: incoming.hash,
            peerValue: asJson(value),
            ...incoming.editedAt === undefined ? {} : { peerEditedAt: incoming.editedAt },
          }
          : {},
      }
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId}`, {
        pairId: deviceId, category, itemId: incoming.id, action: 'applied',
      })
      return 'applied'
    }
    // Concurrent histories: no common ancestor (first contact) or both sides
    // moved away from the base. Both are settled the same way: the last user
    // edit wins, deterministically. Only a genuinely simultaneous edit blocks,
    // and only when the pair opted in.
    if (order === 'concurrent') {
      return await this.mergeConcurrent(
        document, state, deviceId, category, incoming, value,
        neverSynced(stored.vector, document.deviceId) ? 'first-contact' : 'both-edited',
      )
    }
    // order === 'before': the peer is newer since the last common ancestor.
    // But a local edit made moments ago may still be in flight; never revert the
    // operator's own action because the peer's observation is merely older.
    const recentLocalEdit = stored.editedAt !== undefined
      && this.now() > stored.editedAt
      && this.now() - stored.editedAt <= LOCAL_EDIT_GRACE_MS
      && stored.hash !== incoming.hash
    if (recentLocalEdit) {
      // Dominate the peer's vector so the next push carries this edit out and
      // the peer adopts it instead of re-sending the stale value.
      const merged = nextVector(document, mergeVectors(stored.vector, incoming.vector))
      state.items[key] = { ...stored, vector: merged, updatedAt: this.now() }
      this.log(document, 'info', `kept local edit ${category}:${incoming.id} (in flight)`, {
        pairId: deviceId, category, itemId: incoming.id, action: 'scan', reason: 'local-wins',
      })
      return 'ignored'
    }
    const blocked = this.blockReasonFor(category, value)
    if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
    const previous = await this.readValue(category, incoming.id, state)
    await this.applyValue(category, incoming.id, value, state)
    const merged = nextVector(document, mergeVectors(stored.vector, incoming.vector))
    state.items[key] = {
      ...withoutDeleted(stored),
      hash: incoming.hash,
      vector: merged,
      baseHash: incoming.hash,
      baseVector: merged,
      updatedAt: this.now(),
      previousValue: asJson(previous),
      previousAt: this.now(),
      previousHash: this.hashOf(category, previous),
    }
    state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
    this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId}`, {
      pairId: deviceId, category, itemId: incoming.id, action: 'applied',
    })
    return 'applied'
  }

  /** Record a blocked item without applying it; the sender keeps its value. */
  private refuse(
    document: SyncStateDocument,
    _state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    reason: SyncBlockReason,
  ): 'blocked' {
    if (!this.shouldLogFailure(`blocked:${deviceId}:${category}:${incoming.id}:${reason}`)) return 'blocked'
    this.log(document, 'warn', `blocked ${category}:${incoming.id} from ${deviceId}: ${reason}`, {
      pairId: deviceId, category, itemId: incoming.id, action: 'blocked', reason,
    })
    return 'blocked'
  }

  /**
   * True when two user edits happened close enough in time that neither device
   * could have seen the other: both stamps known and within the window, or (no
   * stamps) the vectors are already known concurrent.
   */
  private editsAreSimultaneous(localAt: number | undefined, peerAt: number | undefined): boolean {
    if (localAt === undefined || peerAt === undefined) return true
    return Math.abs(localAt - peerAt) <= this.editWindowMs
  }

  /**
   * Last-writer-wins for a concurrent edit: the later user edit wins, and the
   * greater device id breaks a tie. Computed identically on both devices.
   */
  private peerEditWins(self: string, peer: string, localAt: number | undefined, peerAt: number | undefined): boolean {
    if (localAt !== undefined && peerAt !== undefined && localAt !== peerAt) return peerAt > localAt
    return peer > self
  }

  /**
   * Merge one settings item per leaf against the common ancestor.
   *
   * This is the class fix for "a stale peer reverted the owner's edit": the
   * item-level comparison saw the peer's whole document as newer and replaced
   * every leaf. Here each leaf is decided on its own real change, so an edit to
   * `parameters.context.budget.rMin` survives a peer that only re-published its
   * untouched copy. Unknown leaves never enter the comparison: the peer's value
   * is first passed through {@link preserveUnknownLeaves}.
   * @param previousPeerValue - the last value the peer published *before* this
   *   observation; decides which absent keys are real deletions.
   */
  private async receiveLeafMerge(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    value: unknown,
    previousPeerValue: unknown,
  ): Promise<ReceiveOutcome> {
    const key = itemKey(category, incoming.id)
    const stored = state.items[key]
    if (stored?.baseValue === undefined) return 'ignored'
    const local = await this.readValue(category, incoming.id, state)
    if (local === undefined) return 'ignored'
    const peerSafe = preserveUnknownLeaves(local, value, previousPeerValue)
    const merged = mergeLeaves(stored.baseValue, local, peerSafe, {
      ...stored.editedAt === undefined ? {} : { localAt: stored.editedAt },
      ...incoming.editedAt === undefined ? {} : { peerAt: incoming.editedAt },
      selfId: document.deviceId,
      peerId: deviceId,
    })
    const localHash = this.hashOf(category, local)
    const mergedHash = this.hashOf(category, merged.value)
    const peerNote = {
      peerHash: incoming.hash,
      peerValue: asJson(value),
      ...incoming.editedAt === undefined ? {} : { peerEditedAt: incoming.editedAt },
    }
    if (mergedHash === localHash) {
      // The peer contributed no changed leaf. Make this observation dominate so
      // the next push carries the local edit; re-publishing never wins.
      const vector = dominateVector(document, stored.vector, incoming.vector)
      state.items[key] = { ...stored, vector, updatedAt: this.now(), ...peerNote }
      this.log(document, 'info', `kept local ${category}:${incoming.id} (leaf merge: ${deviceId} had no changed leaf)`, {
        pairId: deviceId, category, itemId: incoming.id, action: 'scan', reason: 'leaf-unchanged',
      })
      return 'ignored'
    }
    const blocked = this.blockReasonFor(category, merged.value)
    if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
    const previous = local
    await this.applyValue(category, incoming.id, merged.value, state, previousPeerValue)
    const settled = await this.settledAfterApply(category, incoming.id, mergedHash)
    // A merged value carries both sides' edits: make it causally dominate both
    // observations so the sender adopts it instead of resending its half.
    const vector = jsonEqual(peerSafe, merged.value)
      ? mergeVectors(stored.vector, incoming.vector)
      : nextVector(document, mergeVectors(stored.vector, incoming.vector))
    const localAt = stored.editedAt
    const peerAt = incoming.editedAt
    const editedAt = localAt === undefined ? peerAt : peerAt === undefined ? localAt : Math.max(localAt, peerAt)
    state.items[key] = {
      ...withoutDeleted(stored),
      hash: settled.hash,
      vector,
      baseHash: settled.hash,
      baseVector: vector,
      updatedAt: this.now(),
      baseValue: settled.after ?? merged.value,
      ...peerNote,
      ...editedAt === undefined ? {} : { editedAt },
      ...localHash === settled.hash ? {} : {
        previousValue: asJson(previous),
        previousAt: this.now(),
        previousHash: localHash,
      },
    }
    state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
    this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId} (leaf merge; local wins ${String(merged.localWins)}, theirs ${String(merged.incomingWins)})`, {
      pairId: deviceId, category, itemId: incoming.id, action: 'applied', reason: 'leaf-merge',
    })
    return 'applied'
  }

  /**
   * Hash the value actually stored after an apply.
   *
   * A receiver-side apply preserves fields the sender does not carry (device
   * state, keys a newer release knows). Recording the sender's hash for the
   * locally different value made the next local scan look like a fresh edit and
   * advanced the counter with no user action — another way a peer becomes
   * "causally newer" for free. Leaf-merged categories therefore hash the
   * read-back value and keep it as the base.
   */
  private async settledAfterApply(category: SyncCategoryId, itemId: string, fallback: string): Promise<{ hash: string; after?: SyncJson }> {
    if (!LEAF_MERGE_CATEGORIES.has(category)) return { hash: fallback }
    const current = await this.readValue(category, itemId)
    if (current === undefined) return { hash: fallback }
    return { hash: this.hashOf(category, current), after: asJson(current) }
  }

  /**
   * Settle a concurrent edit with no operator prompt by default. The last user
   * edit wins; if the peer's value wins it is applied and the replaced value is
   * kept for Undo. A blocking row is opened only when the pair opted in to
   * "Ask me on simultaneous edits" *and* the two edits were truly simultaneous.
   */
  private async mergeConcurrent(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    value: unknown,
    reason: SyncConflictReason,
  ): Promise<ReceiveOutcome> {
    const key = itemKey(category, incoming.id)
    const stored = state.items[key]
    if (stored !== undefined && state.askOnSimultaneousEdits === true
      && this.editsAreSimultaneous(stored.editedAt, incoming.editedAt)) {
      return await this.openConflict(document, state, deviceId, category, incoming, value, reason, 'conflict')
    }
    if (this.peerEditWins(document.deviceId, deviceId, stored?.editedAt, incoming.editedAt)) {
      const blocked = this.blockReasonFor(category, value)
      if (blocked !== undefined) return this.refuse(document, state, deviceId, category, incoming, blocked)
      const previous = stored === undefined ? undefined : await this.readValue(category, incoming.id, state)
      await this.applyValue(category, incoming.id, value, state, stored?.peerValue)
      const settled = await this.settledAfterApply(category, incoming.id, incoming.hash)
      const merged = nextVector(document, mergeVectors(stored?.vector ?? {}, incoming.vector))
      const undoFields = previous === undefined ? {} : {
        previousValue: asJson(previous),
        previousAt: this.now(),
        previousHash: this.hashOf(category, previous),
      }
      state.items[key] = {
        ...stored === undefined ? {} : withoutDeleted(stored),
        hash: settled.hash,
        vector: merged,
        baseHash: settled.hash,
        baseVector: merged,
        updatedAt: this.now(),
        ...settled.after === undefined ? {} : { baseValue: settled.after },
        ...undoFields,
      }
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      this.log(document, 'info', `kept ${category}:${incoming.id} from ${deviceId} (last edit wins), replaced the local value`, {
        pairId: deviceId, category, itemId: incoming.id, action: 'applied', reason,
      })
      return 'applied'
    }
    if (stored !== undefined) {
      const vector = dominateVector(document, stored.vector, incoming.vector)
      state.items[key] = { ...stored, vector, updatedAt: this.now() }
    }
    state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
    this.log(document, 'info', `kept local ${category}:${incoming.id} (last edit wins over ${deviceId})`, {
      pairId: deviceId, category, itemId: incoming.id, action: 'scan', reason: 'local-wins',
    })
    return 'ignored'
  }

  /**
   * Auto-resolve every stored conflict under the current rules so no blocking
   * row survives a load or a mode change: one-way follows the authoritative
   * side, `both` takes the last writer (vector order, then device id). Applied
   * remote values are logged as undoable activity rows.
   * @param deviceId - one pair, or every pair when omitted.
   */
  private async autoResolveConflicts(deviceId?: string): Promise<void> {
    const snapshot = this.state.load()
    const devices = deviceId === undefined ? Object.keys(snapshot.pairs) : [deviceId]
    for (const device of devices) {
      const pairState = snapshot.pairs[device]
      // An opted-in pair keeps its blocking rows for the operator to decide.
      if (pairState?.askOnSimultaneousEdits === true) continue
      const pending = pairState?.conflicts ?? []
      if (pending.length === 0) continue
      const ids = pending.map(conflict => conflict.id)
      await this.state.transact(async (document) => {
        const state = ensurePair(document, device)
        for (const id of ids) {
          const conflict = state.conflicts.find(entry => entry.id === id)
          if (conflict === undefined) continue
          await this.settleConflict(document, state, device, conflict)
        }
      })
    }
  }

  /** Settle one stored conflict deterministically and clear its row. */
  private async settleConflict(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    conflict: SyncConflict,
  ): Promise<void> {
    const key = itemKey(conflict.category, conflict.itemId)
    const mode = state.modes[conflict.category]
    const pinned = document.pins[key] === true
    let takePeer: boolean
    if (pinned || mode === 'send') {
      takePeer = false
    } else if (mode === 'receive') {
      takePeer = true
    } else {
      const order = compareVectors(conflict.mineVector, conflict.theirsVector)
      takePeer = order === 'before' ? true : order === 'after' ? false : conflict.deviceId > document.deviceId
    }
    state.conflicts = state.conflicts.filter(entry => entry.id !== conflict.id)
    state.pending = state.pending.filter(entry => !(entry.category === conflict.category && entry.itemId === conflict.itemId))
    const stored = state.items[key]
    if (!takePeer) {
      if (stored !== undefined) {
        state.items[key] = {
          ...stored,
          vector: nextVector(document, mergeVectors(stored.vector, conflict.theirsVector)),
          updatedAt: this.now(),
        }
      }
      this.log(document, 'info', `kept local ${conflict.category}:${conflict.itemId} (auto-resolved over ${deviceId})`, {
        pairId: deviceId, category: conflict.category, itemId: conflict.itemId, action: 'scan', reason: 'auto',
      })
      return
    }
    const deleting = conflict.reason === 'delete-vs-edit' && (conflict.theirs === null || conflict.theirs === undefined)
    if (deleting) {
      await this.deleteValue(conflict.category, conflict.itemId)
      const hash = this.hashOf(conflict.category, undefined)
      const vector = nextVector(document, mergeVectors(conflict.mineVector, conflict.theirsVector))
      state.items[key] = { hash, vector, baseHash: hash, baseVector: vector, deleted: true, updatedAt: this.now() }
    } else if (conflict.theirs !== undefined && this.blockReasonFor(conflict.category, conflict.theirs) === undefined) {
      const previous = await this.readValue(conflict.category, conflict.itemId, state)
      await this.applyValue(conflict.category, conflict.itemId, conflict.theirs, state)
      const hash = this.hashOf(conflict.category, conflict.theirs)
      const vector = nextVector(document, mergeVectors(conflict.mineVector, conflict.theirsVector))
      const undoFields = previous === undefined ? {} : {
        previousValue: asJson(previous),
        previousAt: this.now(),
        previousHash: this.hashOf(conflict.category, previous),
      }
      state.items[key] = {
        ...stored === undefined ? {} : withoutDeleted(stored),
        hash,
        vector,
        baseHash: hash,
        baseVector: vector,
        updatedAt: this.now(),
        ...undoFields,
      }
    } else if (stored !== undefined) {
      // No portable value (e.g. sealed key material this side cannot store):
      // still adopt the dominating vector so it never reopens.
      state.items[key] = {
        ...stored,
        vector: nextVector(document, mergeVectors(stored.vector, conflict.theirsVector)),
        updatedAt: this.now(),
      }
    }
    this.log(document, 'info', `kept ${conflict.category}:${conflict.itemId} from ${deviceId} (auto-resolved), replaced the local value`, {
      pairId: deviceId, category: conflict.category, itemId: conflict.itemId, action: 'applied', reason: 'auto',
    })
  }

  private async openConflict(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    value: unknown,
    reason: SyncConflictReason,
    label: SyncLogAction,
  ): Promise<ReceiveOutcome> {
    const mine = await this.readValue(category, incoming.id, state)
    const id = sharedConflictId(
      document.deviceId, deviceId, category, incoming.id,
      this.hashOf(category, mine), this.hashOf(category, value),
    )
    // A decision for this exact pair of values already exists (possibly made
    // before this side ever saw the conflict): never ask again.
    if (state.resolved?.[id] !== undefined) {
      state.conflicts = state.conflicts.filter(conflict => conflict.id !== id)
      return 'ignored'
    }
    const existing = state.conflicts.find(conflict => conflict.category === category && conflict.itemId === incoming.id)
    if (existing?.id === id) return 'conflict'
    // Replace any older row for the same item; never keep two.
    state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
    const stored = state.items[itemKey(category, incoming.id)]
    state.conflicts.push({
      id,
      category,
      itemId: incoming.id,
      deviceId,
      mine: asJson(mine),
      theirs: asJson(value),
      mineVector: stored?.vector ?? {},
      theirsVector: incoming.vector,
      reason,
      ...stored?.baseHash === undefined ? {} : { baseHash: stored.baseHash },
      diff: fieldDiff(this.normalized(category, mine), this.normalized(category, value)),
      summary: conflictSummary(
        category,
        incoming.id,
        mine,
        value,
        fieldDiff(this.normalized(category, mine), this.normalized(category, value)),
        this.pairOf(deviceId)?.name ?? 'peer',
      ),
      at: this.now(),
    })
    this.log(document, 'warn', `conflict ${category}:${incoming.id} with ${deviceId} (${reason})`, {
      pairId: deviceId, category, itemId: incoming.id, action: label, reason,
    })
    return 'conflict'
  }

  /**
   * Detect local additions, edits, and deletions and bump their vectors.
   * @param document - the transaction document (owns the counter).
   * @param state - the pair state.
   * @param only - when given, scan only these categories (an edit-time bump for
   *   one namespace must not re-read every unrelated settings surface).
   */
  private async scanLocal(
    document: SyncStateDocument,
    state: SyncPairState,
    only?: readonly SyncCategoryId[],
  ): Promise<void> {
    // Only categories that can actually flow need a local read. Scanning an
    // `off` category re-reads settings/credentials/skills for nothing on every
    // run; when a category is switched back on the next scan picks it up.
    const categories = only ?? SYNC_CATEGORIES.filter(category => state.modes[category] !== 'off')
    for (const category of categories) {
      if (category === 'provider-keys' && !state.withKeys) continue
      const current = category === 'provider-keys'
        ? await this.localKeyItems()
        : await this.localItems(category, state)
      if (current === undefined) continue
      for (const [id, value] of current) {
        const key = itemKey(category, id)
        const hash = this.hashOf(category, value)
        const stored = state.items[key]
        if (stored === undefined) {
          // A local item first observed through one pair must reuse the vector
          // another pair state already assigned it instead of bumping a fresh,
          // pair-local version. Without this the same item reaches a 3-device
          // mesh as `{A:1}` over one pair and `{A:2}` over another, so the relay
          // looks like a second edit and drifts. Bump only for a genuinely new
          // item or a hash no pair state has recorded yet (a real local edit).
          const shared = sharedItemVector(document, key, hash)
          const vector = shared.sameHash
            ? shared.vector
            : nextVector(document, shared.known ? shared.vector : {})
          state.items[key] = {
            hash, vector, baseHash: hash, baseVector: vector, updatedAt: this.now(), editedAt: this.now(),
            ...LEAF_MERGE_CATEGORIES.has(category) ? { baseValue: asJson(value) } : {},
          }
        } else if (stored.hash === hash && LEAF_MERGE_CATEGORIES.has(category) && stored.deleted !== true) {
          // Backfill the common-ancestor value for a state written before leaf
          // merge existed (or before peerValue tracking). No bump: the content
          // did not change, so this is not an edit.
          if (stored.baseValue === undefined || stored.peerValue === undefined) {
            state.items[key] = {
              ...stored,
              ...stored.baseValue === undefined ? { baseValue: asJson(value) } : {},
              ...stored.peerValue === undefined ? { peerValue: asJson(value) } : {},
              ...stored.peerHash === undefined ? { peerHash: hash } : {},
            }
          }
        } else if (stored.hash !== hash || stored.deleted === true) {
          state.items[key] = {
            ...withoutDeleted(stored),
            hash,
            // A local edit descends from the common ancestor: keep every
            // device entry the base already knows, then advance ours. Bumping
            // from `stored.vector` alone dropped entries and made a later
            // edit look concurrent.
            vector: nextVector(document, mergeVectors(stored.vector, stored.baseVector ?? {})),
            updatedAt: this.now(),
            editedAt: this.now(),
          }
          state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === id))
        }
      }
      for (const [key, meta] of Object.entries(state.items)) {
        const parsed = splitKey(key)
        if (parsed === undefined || parsed.category !== category) continue
        if (meta.deleted === true) continue
        if (category === 'permissions' && parsed.itemId === 'grants' && state.withGrants !== true) continue
        if (current.has(parsed.itemId)) continue
        state.items[key] = {
          ...meta,
          deleted: true,
          vector: nextVector(document, meta.vector),
          updatedAt: this.now(),
          editedAt: this.now(),
        }
      }
    }
  }

  /** Enumerate credential records and referenced refs that carry provider keys. */
  private async localKeyItems(): Promise<LocalItems | undefined> {
    const credentials = this.deps.credentials?.()
    if (credentials === undefined) return undefined
    let records: readonly { key: string; kind: string }[]
    try { records = await credentials.listRecords() } catch { return undefined }
    const items: LocalItems = new Map()
    for (const record of records) {
      if (!isKeyScope(scopeOf(record.key))) continue
      try {
        const value = await credentials.readRecord(record.key as never)
        if (value !== undefined) items.set(record.key, value)
      } catch {
        // A record that cannot be read is skipped, never turned into a deletion.
      }
    }
    // Provider rows name references (`apiKeyEnv`, pool `credentialRef`) that
    // the credentials record half cannot enumerate. Carry the stored values of
    // exactly those references, and only from the provider-managed writable
    // layer: an ambient environment value belongs to this process, not to the
    // paired device.
    for (const ref of this.referencedCredentialRefs()) {
      try {
        const resolved = await credentials.resolve?.(ref)
        if (resolved !== undefined && resolved.value.length > 0
          && (resolved.source === undefined || resolved.source === 'file')) {
          items.set(referenceItemId(ref), resolved.value)
        }
      } catch {
        // An unreadable reference is absent, never a deletion.
      }
    }
    return items
  }

  /**
   * Credential references named by the local provider rows. Records cannot
   * discover these (the reference half has no enumeration), so the profiles
   * are the discovery path. Only settings-shaped references are collected;
   * pool internals themselves stay device-local and are not synchronized.
   * @returns the referenced names, in profile order.
   */
  private referencedCredentialRefs(): Set<string> {
    const refs = new Set<string>()
    const providers = recordField(this.namespace(PROVIDER_NS) ?? {}, 'providers')
    if (providers === undefined) return refs
    const add = (value: unknown): void => {
      if (typeof value === 'string' && isPortableReferenceName(value)) refs.add(value)
    }
    for (const profile of Object.values(providers)) {
      const record = asRecord(profile)
      if (record === undefined) continue
      add(record['apiKeyEnv'])
      add(record['credentialRef'])
      const pool = asRecord(record['pool'])
      const identities = Array.isArray(pool?.['identities']) ? pool['identities'] as readonly unknown[] : []
      for (const identity of identities) {
        const entry = asRecord(identity)
        if (entry === undefined) continue
        if (entry['enabled'] === false) continue
        add(entry['credentialRef'])
      }
    }
    return refs
  }

  // ── Category adapters ────────────────────────────────────────────────────

  /** Current local values for one category; `undefined` when its seam is absent. */
  private async localItems(category: SyncCategoryId, state?: SyncPairState): Promise<LocalItems | undefined> {
    switch (category) {
      case 'providers': {
        const value = this.namespace(PROVIDER_NS)
        if (value === undefined) return undefined
        const providers = recordField(value, 'providers')
        return providers === undefined ? new Map() : new Map(Object.entries(providers))
      }
      case 'groups': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const chains = recordField(value, 'chains')
        return chains === undefined ? new Map() : new Map(Object.entries(chains))
      }
      case 'catalog': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const items = new Map<string, unknown>()
        for (const field of ['catalogRules', 'uiPreferences'] as const) {
          if (Object.hasOwn(value, field)) items.set(field, value[field])
        }
        return items
      }
      case 'search': {
        const value = this.namespace(WEB_NS)
        if (value === undefined) return undefined
        const picked: Record<string, unknown> = {}
        for (const field of ['searchProvider', 'fetchProvider'] as const) {
          if (value[field] !== undefined) picked[field] = value[field]
        }
        return Object.keys(picked).length === 0 ? new Map() : new Map([['config', picked]])
      }
      case 'default-model': {
        const value = this.namespace(DEFAULT_MODEL_NS)
        if (value === undefined) return undefined
        const picked: Record<string, unknown> = {}
        for (const field of ['provider', 'model', 'chain', 'reasoningEffort'] as const) {
          if (value[field] !== undefined) picked[field] = value[field]
        }
        return Object.keys(picked).length === 0 ? new Map() : new Map([['default', chainChoice(picked)]])
      }
      case 'skills': {
        const read = readSkillTrees(this.skillRoots())
        for (const name of read.skipped) this.logOnly('warn', `skill ${name} skipped: too large or unreadable`)
        return read.skills
      }
      case 'plugins': {
        const bundles = this.deps.bundles?.()
        if (bundles === undefined) return undefined
        let list: readonly SyncBundle[]
        try { list = await bundles.listBundles() } catch { return undefined }
        const items = new Map<string, unknown>()
        for (const bundle of list) {
          if (!bundle.installed) continue
          const value = {
            id: bundle.name,
            ...bundle.version === undefined ? {} : { version: bundle.version },
            ...bundle.source === undefined ? {} : { source: bundle.source },
            enabled: bundle.enabled,
            ...isLocalBundleSource(bundle.source) ? { localPath: true } : {},
          }
          items.set(bundle.name, value)
        }
        return items
      }
      case 'mcp': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const servers = recordField(value, 'mcpServers')
        if (servers === undefined) return new Map()
        return new Map(Object.entries(servers).map(([id, entry]) => [id, this.mcpValue(entry, state)]))
      }
      case 'roles': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const entries = prefixedEntries(value, ['roles', 'personas'])
        const out: LocalItems = new Map()
        for (const [id, entry] of entries) out.set(id, chainChoice(entry))
        return out
      }
      case 'councils': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const councils = recordField(value, 'councils')
        return councils === undefined ? new Map() : new Map(Object.entries(councils))
      }
      case 'presets': {
        const value = this.namespace(PRESET_NS)
        if (value === undefined) return undefined
        const items = new Map<string, unknown>()
        for (const field of PRESET_FIELDS) {
          if (Object.hasOwn(value, field)) items.set(field, value[field])
        }
        return items
      }
      case 'tool-groups': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const root = recordField(value, 'toolGroups')
        if (root === undefined) return new Map()
        return prefixedEntries(root, ['groups', 'seats'])
      }
      case 'permissions': {
        const value = this.namespace(ORCH_NS)
        if (value === undefined) return undefined
        const permissions = recordField(value, 'permissions')
        if (permissions === undefined) return new Map()
        const items = new Map<string, unknown>()
        for (const field of PERMISSION_FIELDS) {
          if (field === 'grants' && state?.withGrants !== true) continue
          if (Object.hasOwn(permissions, field)) items.set(field, permissions[field])
        }
        return items
      }
      case 'settings': {
        const settings = this.deps.settings?.()
        if (settings === undefined) return undefined
        const items = new Map<string, unknown>()
        for (const ns of GENERAL_SETTINGS_NAMESPACES) {
          const picked = filteredNamespace(settings, ns)
          if (picked !== undefined) items.set(ns, picked)
        }
        const parameters = recordField(this.namespace(ORCH_NS) ?? {}, 'parameters')
        if (parameters !== undefined) items.set('parameters', parameters)
        return items
      }
      case 'provider-keys':
        return undefined
    }
  }

  /** Current local item value (including credential records and references). */
  private async readValue(category: SyncCategoryId, itemId: string, state?: SyncPairState): Promise<unknown> {
    if (category === 'provider-keys') {
      const credentials = this.deps.credentials?.()
      if (credentials === undefined) return undefined
      const reference = referenceOfItem(itemId)
      if (reference !== undefined) {
        try { return (await credentials.resolve?.(reference))?.value } catch { return undefined }
      }
      try { return await credentials.readRecord(itemId as never) } catch { return undefined }
    }
    return (await this.localItems(category, state))?.get(itemId)
  }

  /** Validate a peer value against this device's registry before applying it. */
  private blockReasonFor(category: SyncCategoryId, value: unknown): SyncBlockReason | undefined {
    // Only the default model is validated: an invalid default would break new
    // sessions. A per-persona route naming a provider/group this device has not
    // materialized is still a valid *assignment* — the runtime falls back — so
    // blocking it would silently leave the persona on "inherit".
    if (category === 'default-model') {
      const chains = recordField(this.namespace(ORCH_NS) ?? {}, 'chains') ?? {}
      const providers = recordField(this.namespace(PROVIDER_NS) ?? {}, 'providers') ?? {}
      const providerKnown = (id: unknown): boolean => Object.hasOwn(providers, String(id))
      const chainKnown = (id: unknown): boolean => Object.hasOwn(chains, String(id))
      const record = asRecord(value)
      if (record !== undefined) {
        if (typeof record['chain'] === 'string' && !chainKnown(record['chain'])) return 'missing-route'
        if (typeof record['provider'] === 'string' && Object.keys(providers).length > 0 && !providerKnown(record['provider'])) {
          return 'missing-route'
        }
        const model = asRecord(record['model'])
        if (model !== undefined) {
          if (typeof model['chain'] === 'string' && !chainKnown(model['chain'])) return 'missing-route'
          if (typeof model['provider'] === 'string' && Object.keys(providers).length > 0 && !providerKnown(model['provider'])) {
            return 'missing-route'
          }
        }
      }
    }
    return undefined
  }

  /**
   * Tell the provider runtime that routes just changed, so a synced provider is
   * registered and its models are fetched now instead of on the next hourly
   * pass. The Host callback is fail-open: a refresh problem must never turn a
   * committed settings write into a sync failure.
   * @param providers - routes whose profile was just written or removed.
   */
  private notifyProvidersApplied(providers: readonly string[]): void {
    if (providers.length === 0) return
    try {
      this.deps.onProvidersApplied?.(providers)
    } catch (error) {
      this.logOnly('warn', `provider refresh after sync apply failed: ${messageOf(error)}`)
    }
  }

  /**
   * Apply one remote value through the owning API.
   * @param peerValue - the last value this pair's peer published, when known;
   *   the settings adapter uses it to distinguish a real removal from a key the
   *   peer's release does not understand.
   */
  private async applyValue(
    category: SyncCategoryId,
    itemId: string,
    value: unknown,
    state?: SyncPairState,
    peerValue?: unknown,
  ): Promise<void> {
    // A remote apply writes settings/credentials, which would otherwise fire a
    // user-edit notification. That notification used to bump the item vector
    // for a change the peer already knows about, manufacturing concurrency out
    // of unrelated pulls. Suppress it for the duration of the apply.
    this.applyingRemote += 1
    try {
      await this.applyValueUnchecked(category, itemId, value, state, peerValue)
    } finally {
      this.applyingRemote -= 1
    }
  }

  private async applyValueUnchecked(
    category: SyncCategoryId,
    itemId: string,
    value: unknown,
    state?: SyncPairState,
    peerValue?: unknown,
  ): Promise<void> {
    if (category === 'provider-keys') {
      const credentials = this.deps.credentials?.()
      if (credentials === undefined) throw new Error('credentials service is not mounted')
      const reference = referenceOfItem(itemId)
      if (reference !== undefined) {
        if (typeof value !== 'string' || value.length === 0) throw new Error(`synced credential reference ${reference} is not a value`)
        if (credentials.set === undefined) throw new Error('credentials service cannot store references')
        await credentials.set(reference, value)
        return
      }
      await credentials.modifyRecord(itemId as never, async () => value)
      return
    }
    if (category === 'skills') {
      writeSkillTree(this.skillsRoot(), value as SkillTreeValue)
      return
    }
    if (category === 'plugins') {
      this.applyBundle(value)
      return
    }
    const settings = this.deps.settings?.()
    if (settings === undefined) throw new Error('settings service is not mounted')
    switch (category) {
      case 'providers': {
        // The wire carries portable intent, but a provider entry also owns
        // device-local runtime state: the fetched `models` catalog and the
        // credential-routing `pool`/`credentialRef`. Replacing the whole entry
        // erased the receiver's catalog and pool, so a synced provider showed
        // up in Settings while its picker and credential binding went empty.
        // Merge portable fields over the local entry and keep local fields.
        // The merge base is re-read on every attempt: a conflict retry triggered
        // by a concurrent key-pool write must not replay a stale local pool.
        await this.mutatePlanned(settings, PROVIDER_NS, (view) => {
          const local = asRecord(recordField(asRecord(view?.value) ?? {}, 'providers')?.[itemId])
          const merged = local === undefined ? value : mergeProviderProfile(local, value)
          const profile = asRecord(merged)
          // A portable pool is device-local and never overwrites the receiver's.
          // When the receiver has no pool of its own, fall back to the sender's
          // first portable pool reference as the single-key `apiKeyEnv`, so the
          // ref that provider-keys carries makes the route usable instead of
          // leaving a pool-only profile with no credential address at all.
          if (local !== undefined && profile !== undefined && state?.withKeys === true) {
            bindProviderFallbackCredential(profile, local, value)
          }
          return [{ op: 'set', path: ['providers', itemId], value: profile ?? merged }]
        })
        this.notifyProvidersApplied([itemId])
        return
      }
      case 'groups':
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: ['chains', itemId], value }])
        return
      case 'catalog':
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: [itemId], value }])
        return
      case 'search': {
        // Set the fields the sender has and clear the ones it does not: an
        // omitted provider field means "unset", otherwise the receiver keeps a
        // stale value and its next scan sees a phantom edit.
        const record = asRecord(value) ?? {}
        const ops: SyncPathOp[] = (['searchProvider', 'fetchProvider'] as const).map(field =>
          Object.hasOwn(record, field) && record[field] !== undefined
            ? { op: 'set' as const, path: [field], value: record[field] }
            : { op: 'unset' as const, path: [field] })
        await this.mutate(settings, WEB_NS, ops)
        return
      }
      case 'default-model': {
        const fields = asRecord(chainChoice(value)) ?? {}
        const ops: SyncPathOp[] = (['provider', 'model', 'chain', 'reasoningEffort'] as const).map(field =>
          Object.hasOwn(fields, field) && fields[field] !== undefined
            ? { op: 'set' as const, path: [field], value: fields[field] }
            : { op: 'unset' as const, path: [field] })
        await this.mutate(settings, DEFAULT_MODEL_NS, ops)
        return
      }
      case 'mcp': {
        const entry = asRecord(value) ?? {}
        const command = typeof entry.command === 'string' ? entry.command : ''
        const local = entry.deviceLocal === true || (command !== '' && !this.commandExists(command))
        const stored = local ? mcpPlaceholder(entry) : cleanMcpEntry(entry)
        const ops: SyncPathOp[] = [
          { op: 'set', path: ['mcpServers', itemId], value: stored },
          { op: 'set', path: ['capabilities', 'mcp', itemId], value: local ? false : stored['enabled'] !== false },
        ]
        await this.mutate(settings, ORCH_NS, ops)
        return
      }
      case 'roles': {
        const parsed = splitPrefixed(itemId, ['roles', 'personas'])
        if (parsed === undefined) throw new Error(`unknown role item ${itemId}`)
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: [parsed.prefix, parsed.id], value: chainChoice(value) }])
        return
      }
      case 'councils':
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: ['councils', itemId], value }])
        return
      case 'presets':
        if (!PRESET_FIELDS.includes(itemId as typeof PRESET_FIELDS[number])) throw new Error(`unknown preset field ${itemId}`)
        await this.mutate(settings, PRESET_NS, [{ op: 'set', path: [itemId], value }])
        return
      case 'tool-groups': {
        const parsed = splitPrefixed(itemId, ['groups', 'seats'])
        if (parsed === undefined) throw new Error(`unknown tool-group item ${itemId}`)
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: ['toolGroups', parsed.prefix, parsed.id], value }])
        return
      }
      case 'permissions':
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: ['permissions', itemId], value }])
        return
      case 'settings': {
        const ns = itemId === 'parameters' ? ORCH_NS : itemId
        const prefix = itemId === 'parameters' ? ['parameters'] as const : [] as const
        const localFields = itemId === 'parameters'
          ? filteredFields(recordField(this.namespace(ORCH_NS) ?? {}, 'parameters') ?? {}, ORCH_NS)
          : filteredNamespace(settings, itemId) ?? {}
        const incomingFields = filteredFields(asRecord(value) ?? {}, ns)
        const peerFields = asRecord(peerValue)
        const ops = planSettingsOps(localFields, incomingFields, peerFields, prefix)
        if (ops.length > 0) await this.mutate(settings, ns, ops)
        return
      }
    }
  }

  /** Remove one item through the owning API; returns why a skill was kept. */
  private async deleteValue(
    category: SyncCategoryId,
    itemId: string,
    dryRun = false,
  ): Promise<{ deleted: boolean; reason?: SyncBlockReason }> {
    this.applyingRemote += 1
    try {
      return await this.deleteValueUnchecked(category, itemId, dryRun)
    } finally {
      this.applyingRemote -= 1
    }
  }

  private async deleteValueUnchecked(
    category: SyncCategoryId,
    itemId: string,
    dryRun = false,
  ): Promise<{ deleted: boolean; reason?: SyncBlockReason }> {
    if (category === 'provider-keys') {
      const credentials = this.deps.credentials?.()
      if (credentials === undefined) throw new Error('credentials service is not mounted')
      const reference = referenceOfItem(itemId)
      if (reference !== undefined) {
        // A receiver-local provider may still name this reference even after
        // the sender stopped using it. Removing its value would silently break
        // that local route, so keep it and let the local owner decide.
        if (this.referencedCredentialRefs().has(reference)) return { deleted: false, reason: 'not-owned' }
        if (credentials.unset === undefined) throw new Error('credentials service cannot remove references')
        await credentials.unset(reference)
        return { deleted: true }
      }
      await credentials.deleteRecord(itemId as never)
      return { deleted: true }
    }
    if (category === 'skills') {
      if (dryRun) {
        const locations = discoverSkillLocations(this.skillRoots()).filter(location => location.name === itemId)
        const owned = locations.some(location => location.kind === 'user-dsh' || location.kind === 'user-agents')
        if (locations.length > 0 && !owned) return { deleted: false, reason: 'not-owned' }
        return { deleted: true }
      }
      const result = deleteSkillTree(this.skillRoots(), itemId)
      if (!result.deleted) return { deleted: false, ...result.reason === 'not-owned' ? { reason: 'not-owned' as const } : {} }
      return { deleted: true }
    }
    const settings = this.deps.settings?.()
    if (settings === undefined) throw new Error('settings service is not mounted')
    const op = (path: readonly string[]): SyncPathOp => ({ op: 'unset', path })
    switch (category) {
      case 'providers':
        await this.mutate(settings, PROVIDER_NS, [op(['providers', itemId])])
        this.notifyProvidersApplied([itemId])
        return { deleted: true }
      case 'groups': await this.mutate(settings, ORCH_NS, [op(['chains', itemId])]); return { deleted: true }
      case 'catalog': await this.mutate(settings, ORCH_NS, [op([itemId])]); return { deleted: true }
      case 'search': await this.mutate(settings, WEB_NS, [op(['searchProvider']), op(['fetchProvider'])]); return { deleted: true }
      case 'default-model':
        await this.mutate(settings, DEFAULT_MODEL_NS, (['provider', 'model', 'chain', 'reasoningEffort'] as const).map(field => op([field])))
        return { deleted: true }
      case 'mcp':
        await this.mutate(settings, ORCH_NS, [op(['mcpServers', itemId]), op(['capabilities', 'mcp', itemId])])
        return { deleted: true }
      case 'roles': {
        const parsed = splitPrefixed(itemId, ['roles', 'personas'])
        if (parsed === undefined) return { deleted: true }
        await this.mutate(settings, ORCH_NS, [op([parsed.prefix, parsed.id])])
        return { deleted: true }
      }
      case 'councils': await this.mutate(settings, ORCH_NS, [op(['councils', itemId])]); return { deleted: true }
      case 'presets': await this.mutate(settings, PRESET_NS, [op([itemId])]); return { deleted: true }
      case 'tool-groups': {
        const parsed = splitPrefixed(itemId, ['groups', 'seats'])
        if (parsed === undefined) return { deleted: true }
        await this.mutate(settings, ORCH_NS, [op(['toolGroups', parsed.prefix, parsed.id])])
        return { deleted: true }
      }
      case 'permissions': await this.mutate(settings, ORCH_NS, [op(['permissions', itemId])]); return { deleted: true }
      case 'settings': {
        if (itemId === 'parameters') {
          const parameters = recordField(this.namespace(ORCH_NS) ?? {}, 'parameters') ?? {}
          await this.mutate(settings, ORCH_NS, Object.keys(parameters).map(key => op(['parameters', key])))
          return { deleted: true }
        }
        const current = filteredNamespace(settings, itemId) ?? {}
        await this.mutate(settings, itemId, Object.keys(current).map(key => op([key])))
        return { deleted: true }
      }
      default:
        return { deleted: true }
    }
  }

  /** Install, enable, or disable one bundle for this OS without blocking the sync call. */
  private applyBundle(value: unknown): void {
    const record = asRecord(value) ?? {}
    const id = typeof record.id === 'string' ? record.id : ''
    if (id === '') return
    const source = typeof record.source === 'string' ? record.source : ''
    if (isLocalBundleSource(source)) {
      this.logOnly('warn', `plugin ${id} can't sync (local path)`)
      return
    }
    const bundles = this.deps.bundles?.()
    if (bundles === undefined) {
      this.logOnly('warn', `plugin ${id} skipped: plugin manager is not mounted`)
      return
    }
    // Defer past the caller's state transaction: the install and its log entry
    // must never nest inside the commit that accepted the manifest.
    setTimeout(() => {
      void (async () => {
        try {
          const list = await bundles.listBundles()
          const existing = list.find(bundle => bundle.name === id)
          if (existing?.installed === true) {
            // Propagate both directions: an explicit disable on the peer must
            // disable here too, not only enabling.
            if (record.enabled === false && existing.enabled !== false) await bundles.setBundleEnabled(id, false)
            else if (record.enabled !== false && existing.enabled !== true) await bundles.setBundleEnabled(id, true)
            return
          }
          await bundles.installBundle(source === '' ? id : source, { enabled: record.enabled !== false })
          this.logOnly('info', `plugin ${id} installed from the sync manifest`)
        } catch (error) {
          this.logOnly('error', `plugin ${id} install failed: ${messageOf(error)}`)
        }
      })()
    }, 0)
  }

  /** Build the wire value for one MCP catalog entry. */
  private mcpValue(entry: unknown, state?: SyncPairState): Record<string, unknown> {
    const record = asRecord(entry) ?? {}
    const command = typeof record.command === 'string' ? record.command : ''
    const commandEntry = command !== '' || record.transport === 'stdio'
    if (commandEntry) {
      if (!this.commandExists(command)) return mcpPlaceholder(record)
      const env = asRecord(record.env) ?? {}
      const localEnv = Object.keys(env).filter(key => looksLikePath(String(env[key])))
      const filteredEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !localEnv.includes(key)))
      return { ...record, env: filteredEnv }
    }
    const headers = asRecord(record.headers) ?? {}
    const secretKeys = Object.keys(headers).filter(key => SECRET_HEADER.test(key))
    if (state?.withKeys === true || secretKeys.length === 0) return { ...record }
    const filtered = Object.fromEntries(Object.entries(headers).filter(([key]) => !secretKeys.includes(key)))
    return { ...record, headers: filtered }
  }

  private commandExists(command: string): boolean {
    if (command === '') return false
    if (this.deps.commandExists !== undefined) return this.deps.commandExists(command)
    if (command.includes('/') || command.includes('\\')) return existsSync(command)
    const path = process.env.PATH ?? ''
    return path.split(':').some(dir => dir !== '' && existsSync(join(dir, command)))
  }

  private skillRoots(): SkillRoots {
    if (this.deps.skills !== undefined) return this.deps.skills
    return { userRoot: this.skillsRoot() }
  }

  private skillsRoot(): string {
    return this.deps.skillsRoot ?? join(dirname(this.deps.connectionsDir), 'skills')
  }

  /** Resolve a chain id to its first concrete link using this device's groups. */
  private readonly resolveChain: ChainResolver = (chainId) => {
    const chains = recordField(this.namespace(ORCH_NS) ?? {}, 'chains')
    const entry = asRecord(chains?.[chainId])
    if (entry === undefined) return undefined
    const links = Array.isArray(entry.links) ? entry.links : []
    const first = asRecord(links[0])
    if (first !== undefined && typeof first.provider === 'string' && typeof first.model === 'string') {
      return { provider: first.provider, model: first.model }
    }
    if (typeof entry.provider === 'string' && typeof entry.model === 'string') {
      return { provider: entry.provider, model: entry.model }
    }
    return undefined
  }

  /** Portable projection used for both hashing and equality. */
  private normalized(category: SyncCategoryId, value: unknown): unknown {
    return normalizeValue(category, value, { resolveChain: this.resolveChain })
  }

  private hashOf(category: SyncCategoryId, value: unknown): string {
    return hashValue(this.normalized(category, value))
  }

  /** Fenced settings write with conflict/lock re-read and retry. */
  private async mutate(settings: SyncSettings, ns: string, ops: readonly SyncPathOp[]): Promise<void> {
    return this.mutatePlanned(settings, ns, () => ops)
  }

  /**
   * Fenced settings write whose operations are *replanned* from each fresh
   * namespace view. A read-modify-write merge (the provider profile keeps the
   * device-local `pool`/`models` read out of the current document) must not
   * replay the value it computed from a snapshot a concurrent writer has since
   * moved: doing so would overwrite that writer's commit — the race that
   * silently reverted a burst of key-pool edits. Re-reading on every attempt
   * keeps the merge base current.
   * @param settings - the settings seam.
   * @param ns - namespace to write.
   * @param plan - builds the operations from the freshly described namespace.
   */
  private async mutatePlanned(
    settings: SyncSettings,
    ns: string,
    plan: (view: { value: unknown; revision: number } | undefined) => readonly SyncPathOp[],
  ): Promise<void> {
    let attempt = 0
    for (;;) {
      const view = settings.describeNamespace(ns)
      try {
        await settings.mutate(ns, plan(view), view?.revision)
        return
      } catch (error) {
        const code = (error as { code?: unknown }).code
        const lockTimeout = code === 'FILE_LOCK_TIMEOUT' || code === 'ELOCKED' || /lock timeout/iu.test(messageOf(error))
        if (attempt >= 5 || (code !== 'SETTINGS_CONFLICT' && code !== 'settings/conflict' && !lockTimeout)) throw error
        attempt += 1
        if (lockTimeout) await new Promise<void>((resolve) => { setTimeout(resolve, 40 * attempt).unref?.() })
      }
    }
  }

  /** Pick a free id for keep-both, deterministic per pair. */
  private async bothItemId(category: SyncCategoryId, itemId: string, deviceId: string): Promise<string> {
    const suffix = deviceId.slice(0, 8)
    const items = await this.localItems(category)
    let candidate = `${itemId}-${suffix}`
    let index = 2
    while (items?.has(candidate) === true) {
      candidate = `${itemId}-${suffix}-${String(index)}`
      index += 1
    }
    return candidate
  }

  private namespace(ns: string): Record<string, unknown> | undefined {
    const value = this.deps.settings?.()?.describeNamespace(ns)?.value
    return asRecord(value)
  }


  private pairOf(deviceId: string): PairView | undefined {
    const pair = this.deps.store.listPairs().find(candidate => candidate.deviceId === deviceId)
    return pair?.stick === true ? undefined : pair
  }

  /** Paired devices that participate in sync; stick entries are never synced. */
  private syncablePairs(): readonly PairView[] {
    return this.deps.store.listPairs().filter(pair => pair.stick !== true)
  }

  private peerCompatOf(deviceId: string): SyncCompatDescriptor | undefined {
    return this.state.load().pairs[deviceId]?.peerCompat ?? this.pairOf(deviceId)?.peerCompat
  }

  private assessmentOf(deviceId: string): CompatAssessment {
    return assessCompat(this.peerCompatOf(deviceId))
  }

  /** Human reason a category is paused, or undefined when it may flow. */
  private categoryPauseReason(deviceId: string, category: SyncCategoryId): string | undefined {
    const assessment = this.assessmentOf(deviceId)
    return this.pauseReasonFrom(assessment, this.pairOf(deviceId)?.name ?? deviceId, category)
  }

  private pauseReasonFrom(assessment: CompatAssessment, name: string, category: SyncCategoryId): string | undefined {
    const row = assessment.categories[category]
    if (row === undefined || row.state !== 'incompatible') return undefined
    switch (row.reason) {
      case 'wire-incompatible': return `update needed: ${name} speaks an incompatible sync protocol`
      case 'peer-unknown-category': return `update needed on ${name} for ${category}`
      case 'local-below-min': return `update this device for ${category}`
      case 'peer-below-min': return `update ${name} for ${category}`
      case 'both-below-min': return `update both devices for ${category}`
      default: return `update needed for ${category}`
    }
  }

  private wireIncompatible(deviceId: string): boolean {
    return this.assessmentOf(deviceId).wireIncompatible
  }

  private assertWireCompatible(callerDeviceId: string): void {
    if (!this.wireIncompatible(callerDeviceId)) return
    const name = this.pairOf(callerDeviceId)?.name ?? callerDeviceId
    throw new RemoteError(
      'peer/version-incompatible',
      `sync is paused: ${name} speaks an incompatible sync protocol; update one device`,
      { reason: 'wire', device: name, required: String(localCompatDescriptor().wire) },
    )
  }

  /** Version a peer can read for one category, or undefined when it does not know it. */
  private targetVersion(peer: SyncCompatDescriptor | undefined, category: SyncCategoryId): number {
    return negotiateCategory(peer, category) ?? 1
  }

  /** Hold an undecodable/invalid item instead of applying it. */
  private quarantine(
    document: SyncStateDocument,
    state: SyncPairState,
    deviceId: string,
    category: SyncCategoryId,
    incoming: SyncWireItem,
    value: unknown,
    reason: string,
  ): void {
    const entry: SyncQuarantineEntry = {
      category,
      itemId: incoming.id,
      deviceId,
      reason,
      vector: incoming.vector,
      at: this.now(),
      ...category === 'provider-keys' ? {} : { value: asJson(value) },
    }
    state.quarantine = [...(state.quarantine ?? []), entry].slice(-100)
    this.log(document, 'warn', `quarantined ${category}:${incoming.id} from ${deviceId}: ${reason}`, {
      pairId: deviceId, category, itemId: incoming.id, action: 'blocked', reason: 'error',
    })
  }

  private async invoke<T>(pair: PairView, method: string, args: unknown): Promise<T> {
    if (this.deps.invoke !== undefined) return await this.deps.invoke(pair, method, args) as T
    const { value, transport } = await this.transport.invoke<T>(pair, method, args)
    // Record which transport actually carried the sync so the log and the
    // pair row agree even when an earlier endpoint was dead.
    this.logOnly('info', `${method} via ${transport.label} (${transport.url})`, undefined, transport.label)
    return value
  }

  private sealValue(sealKey: string, category: SyncCategoryId, itemId: string, value: unknown): SealedValue {
    const envelope: SealedEnvelope = seal(sealKey, JSON.stringify(value), `${KEY_AAD}:${category}:${itemId}`, this.now())
    return { v: 1, nonce: envelope.nonce, ts: envelope.ts, ciphertext: envelope.ciphertext }
  }

  private openSealed(sealKey: string, category: SyncCategoryId, itemId: string, sealed: SealedValue): unknown {
    return JSON.parse(open(sealKey, sealed as SealedEnvelope, `${KEY_AAD}:${category}:${itemId}`).toString('utf8')) as unknown
  }

  /** Open nested key material, trying the current then any re-key grace key. */
  private openSealedWithGrace(
    deviceId: string,
    sealKey: string,
    category: SyncCategoryId,
    itemId: string,
    sealed: SealedValue,
  ): unknown {
    const keys = this.deps.store.sealKeysForOpening?.(deviceId) ?? [sealKey]
    let last: unknown
    for (const key of keys) {
      try { return this.openSealed(key, category, itemId, sealed) } catch (error) { last = error }
    }
    throw last instanceof Error ? last : new Error('sealed value could not be opened')
  }

  private pinRows(document: SyncStateDocument): SyncPinRow[] {
    return Object.keys(document.pins).sort().flatMap((key) => {
      const parsed = splitKey(key)
      return parsed === undefined ? [] : [{ category: parsed.category, itemId: parsed.itemId, key }]
    })
  }

  private log(
    document: SyncStateDocument,
    level: SyncLogEntry['level'],
    message: string,
    extra: Omit<SyncLogEntry, 'at' | 'level' | 'message'> = {},
  ): void {
    document.log.push({ at: this.now(), level, message, ...extra })
    if (document.log.length > 50) document.log.splice(0, document.log.length - 50)
    this.logSink?.(level, message)
  }

  private logOnly(
    level: SyncLogEntry['level'],
    message: string,
    extra?: Omit<SyncLogEntry, 'at' | 'level' | 'message'>,
    transport?: string,
  ): void {
    const detail = { ...extra, ...transport === undefined ? {} : { transport } }
    void this.state.transact((document) => { this.log(document, level, message, detail) }).catch(() => {})
  }

  /**
   * True when an identical failure may be logged now (at most once an hour).
   * @param key - stable pair/problem key.
   */
  private shouldLogFailure(key: string): boolean {
    const last = this.failureLoggedAt.get(key)
    if (last !== undefined && this.now() - last < FAILURE_LOG_INTERVAL_MS) return false
    this.failureLoggedAt.set(key, this.now())
    return true
  }
}

/** How long an identical pair failure stays out of the log. */
const FAILURE_LOG_INTERVAL_MS = 60 * 60_000

/** Whether a failure means the peer rejected this server's credentials. */
function isAuthFailure(message: string): boolean {
  return /authentication failed|unauthorized|peer\/forbidden|HTTP 401/iu.test(message)
}

/** Short display value for a conflict summary. */
function shortValue(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value.length > 60 ? `${value.slice(0, 57)}…` : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const json = JSON.stringify(value)
  return json.length > 60 ? `${json.slice(0, 57)}…` : json
}

/** A route-shaped value rendered as `provider/model` or `chain:<id>`. */
function routeLabel(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record['provider'] === 'string' && typeof record['model'] === 'string') {
    return `${record['provider']}/${record['model']}`
  }
  if (typeof record['chain'] === 'string') return `chain:${record['chain']}`
  return undefined
}

/** Human label for one conflict field path. */
function fieldLabel(path: string): string {
  return path === '(value)' ? 'value' : path
}

/**
 * One-line conflict summary for the device row, e.g.
 * `default model: provider/a (here) vs provider/b (peer) `.
 * @param category - sync category.
 * @param itemId - item id.
 * @param mine - this device's value.
 * @param theirs - the peer's value.
 * @param diff - bounded field differences.
 * @param peerName - the paired device's display name.
 * @returns a compact summary string.
 */
function conflictSummary(
  category: SyncCategoryId,
  itemId: string,
  mine: unknown,
  theirs: unknown,
  diff: readonly { readonly path: string; readonly mine: SyncJson; readonly theirs: SyncJson }[] | undefined,
  peerName: string,
): string {
  const subject = category === 'default-model' ? 'default model' : `${category}: ${itemId}`
  const mineRoute = routeLabel(mine)
  const theirsRoute = routeLabel(theirs)
  if (mineRoute !== undefined || theirsRoute !== undefined) {
    return `${subject}: ${mineRoute ?? shortValue(mine)} (here) vs ${theirsRoute ?? shortValue(theirs)} (${peerName})`
  }
  const first = diff?.[0]
  if (first === undefined) return `${subject}: ${shortValue(mine)} (here) vs ${shortValue(theirs)} (${peerName})`
  return `${subject}: ${fieldLabel(first.path)} ${shortValue(first.mine)} (here) vs ${shortValue(first.theirs)} (${peerName})`
}

function emptyPair(): SyncPairState {
  return {
    modes: defaultModes(), withKeys: false, withGrants: false, autoApplyDeletions: false,
    askOnSimultaneousEdits: false,
    items: {}, conflicts: [], pending: [],
  }
}

function ensurePair(document: SyncStateDocument, deviceId: string): SyncPairState {
  const existing = document.pairs[deviceId]
  if (existing !== undefined) return existing
  const created = emptyPair()
  document.pairs[deviceId] = created
  return created
}

/** True when no device other than this one has ever contributed to the item. */
function neverSynced(vector: VersionVector, self: string): boolean {
  return !Object.entries(vector).some(([device, counter]) => device !== self && counter > 0)
}

function itemKey(category: SyncCategoryId, itemId: string): string {
  return `${category}:${itemId}`
}

function splitKey(key: string): { category: SyncCategoryId; itemId: string } | undefined {
  const index = key.indexOf(':')
  if (index <= 0) return undefined
  const category = key.slice(0, index) as SyncCategoryId
  if (!SYNC_CATEGORIES.includes(category)) return undefined
  const itemId = key.slice(index + 1)
  return itemId.length === 0 ? undefined : { category, itemId }
}

function conflictId(deviceId: string, category: SyncCategoryId, itemId: string): string {
  return `${deviceId}:${category}:${itemId}`
}

/**
 * Deterministic conflict id computed identically on both paired devices: the
 * sorted device ids, category, item id, and the sorted hashes of the two
 * conflicting values. Both sides see the same two values, so a decision made
 * on either device names the same conflict on the other.
 */
function sharedConflictId(
  selfDeviceId: string,
  peerDeviceId: string,
  category: SyncCategoryId,
  itemId: string,
  leftHash: string,
  rightHash: string,
): string {
  const devices = [selfDeviceId, peerDeviceId].sort()
  const hashes = [leftHash, rightHash].sort()
  return `${devices[0]}|${devices[1]}|${category}|${itemId}|${hashes[0]}|${hashes[1]}`
}

function pendingOf(deviceId: string, category: SyncCategoryId, itemId: string, vector: VersionVector, at: number): SyncPendingDeletion {
  return { id: `${deviceId}:${category}:${itemId}`, category, itemId, deviceId, vector, at }
}

/** Increment the document counter and stamp the local device's next vector entry. */
/** Copy an item meta without the tombstone flag (for an item that reappeared). */
function withoutDeleted(meta: SyncItemMeta): SyncItemMeta {
  const out: SyncItemMeta = { hash: meta.hash, vector: meta.vector, updatedAt: meta.updatedAt }
  if (meta.editedAt !== undefined) out.editedAt = meta.editedAt
  if (meta.previousValue !== undefined) out.previousValue = meta.previousValue
  if (meta.previousAt !== undefined) out.previousAt = meta.previousAt
  if (meta.previousHash !== undefined) out.previousHash = meta.previousHash
  if (meta.baseHash !== undefined) out.baseHash = meta.baseHash
  if (meta.baseVector !== undefined) out.baseVector = meta.baseVector
  if (meta.baseValue !== undefined) out.baseValue = meta.baseValue
  if (meta.peerValue !== undefined) out.peerValue = meta.peerValue
  if (meta.peerHash !== undefined) out.peerHash = meta.peerHash
  if (meta.peerEditedAt !== undefined) out.peerEditedAt = meta.peerEditedAt
  if (meta.legacyBaseline === true) out.legacyBaseline = true
  return out
}

/** Merge vectors and make sure this device has an observation entry. */
function observationVector(document: SyncStateDocument, base: VersionVector): VersionVector {
  const merged = { ...base }
  if ((merged[document.deviceId] ?? 0) === 0) {
    document.counter += 1
    merged[document.deviceId] = document.counter
  }
  return merged
}

function nextVector(document: SyncStateDocument, base: VersionVector): VersionVector {
  document.counter += 1
  return { ...base, [document.deviceId]: document.counter }
}

/**
 * Merge every pair state's recorded vector for one item so an item observed by
 * more than one pair shares a single version. `sameHash` is true when a pair
 * state already holds this exact normalized content (a relayed/unchanged item);
 * `known` is true when any pair state has ever recorded the item.
 */
function sharedItemVector(
  document: SyncStateDocument,
  key: string,
  hash: string,
): { vector: VersionVector; sameHash: boolean; known: boolean } {
  let vector: VersionVector = {}
  let sameHash = false
  let known = false
  for (const pair of Object.values(document.pairs)) {
    const meta = pair.items[key]
    if (meta === undefined) continue
    known = true
    vector = mergeVectors(vector, meta.vector)
    if (meta.deleted !== true && meta.hash === hash) sameHash = true
  }
  return { vector, sameHash, known }
}

/**
 * Merge an incoming observation into the stored vector, bumping this device
 * only when the merge alone does not already dominate the peer. A repeated
 * stale observation must not keep advancing the counter: that is what made
 * unrelated scans look like concurrent edits.
 * @param document - the transaction document (owns the counter).
 * @param stored - this item's current vector.
 * @param incoming - the peer's observation.
 * @returns a vector that dominates `incoming`.
 */
function dominateVector(document: SyncStateDocument, stored: VersionVector, incoming: VersionVector): VersionVector {
  const merged = mergeVectors(stored, incoming)
  return compareVectors(merged, incoming) === 'after' ? merged : nextVector(document, merged)
}

function recordField(value: Record<string, unknown>, field: string): Record<string, unknown> | undefined {
  const entry = value[field]
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/**
 * Keep a chain route's group id as the user's choice and drop the materialized
 * `provider`/`model` head. A concrete route is returned unchanged; a null
 * (explicit inherit) is passed through.
 * @param value - a route-shaped value.
 * @returns the route without a device-materialized head when it carries a chain.
 */
function chainChoice(value: unknown): unknown {
  const record = asRecord(value)
  if (record === undefined || typeof record['chain'] !== 'string') return value
  const out: Record<string, unknown> = { ...record }
  Reflect.deleteProperty(out, 'provider')
  Reflect.deleteProperty(out, 'model')
  return out
}

function scopeOf(key: string): string {
  const index = key.indexOf('/')
  return index < 0 ? key : key.slice(0, index)
}

/** Credential scopes this phase transfers: LLM providers and web search/fetch providers. */
function isKeyScope(scope: string): boolean {
  return scope === KEY_SCOPE || scope.startsWith('llm-') || /search|fetch/u.test(scope) || /(^|-)web($|-)/u.test(scope)
}

function asJson(value: unknown): SyncJson {
  return value as SyncJson
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Structural equality for two small compatibility descriptors. */
function sameCompat(left: SyncCompatDescriptor, right: SyncCompatDescriptor): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Agent-preset settings fields that may travel. */
const PRESET_FIELDS = ['default', 'selectedDefault', 'hideSystem', 'overrides'] as const

/** Permission document sections; grants is included only with the pair toggle. */
const PERMISSION_FIELDS = ['defaults', 'tools', 'bashPatterns', 'agents', 'grants'] as const

/** Split `<prefix>.<id>` into its known prefix and the remaining id. */
function splitPrefixed(itemId: string, prefixes: readonly string[]): { prefix: string; id: string } | undefined {
  const index = itemId.indexOf('.')
  if (index <= 0) return undefined
  const prefix = itemId.slice(0, index)
  if (!prefixes.includes(prefix)) return undefined
  const id = itemId.slice(index + 1)
  return id === '' ? undefined : { prefix, id }
}

/** Flatten dict fields into `<prefix>.<id>` item rows. */
function prefixedEntries(value: Record<string, unknown>, fields: readonly string[]): LocalItems {
  const items: LocalItems = new Map()
  for (const field of fields) {
    const entries = recordField(value, field)
    if (entries === undefined) continue
    for (const [id, entry] of Object.entries(entries)) items.set(`${field}.${id}`, entry)
  }
  return items
}

/** A namespace value with device/config fields removed, or undefined when absent. */
function filteredNamespace(settings: SyncSettings, ns: string): Record<string, unknown> | undefined {
  const value = asRecord(settings.describeNamespace(ns)?.value)
  return value === undefined ? undefined : filteredFields(value, ns)
}

/** Drop device/config fields from one settings namespace by exact key. */
function filteredFields(value: Record<string, unknown>, ns: string): Record<string, unknown> {
  const scoped = NAMESPACE_DEVICE_FIELDS[ns] ?? []
  const settingsNamespace = (GENERAL_SETTINGS_NAMESPACES as readonly string[]).includes(ns)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (DEVICE_FIELDS.has(key) || scoped.includes(key)) continue
    // Only UI/general settings namespaces drop the documented per-device
    // bookkeeping. `parameters` and other user data are never filtered by the
    // timestamp-like rule.
    if (settingsNamespace && (SETTINGS_DEVICE_STATE_FIELDS.has(key) || SETTINGS_DEVICE_STATE_PATTERN.test(key))) continue
    out[key] = entry
  }
  return out
}

/**
 * Build the leaf path operations for one incoming settings document.
 *
 * A field present in the incoming value is set (or recursed into, so an
 * untouched nested sibling survives). A field absent from the incoming value is
 * **unset only when the peer previously published it** — that is a real
 * removal. A field the peer never published is a local key the peer's release
 * does not understand (or a newer key introduced elsewhere), and is preserved
 * untouched. This is what makes an older peer safe to sync with: it can never
 * delete a key it cannot see.
 * @param local - this device's filtered value.
 * @param incoming - the peer's filtered value.
 * @param peer - the peer's previous filtered value, when known.
 * @param prefix - settings path prefix (`['parameters']` for the parameters item).
 * @returns ordered path operations (possibly empty).
 */
function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function planSettingsOps(
  local: Record<string, unknown>,
  incoming: Record<string, unknown>,
  peer: Record<string, unknown> | undefined,
  prefix: readonly string[],
): SyncPathOp[] {
  const ops: SyncPathOp[] = []
  for (const [key, localValue] of Object.entries(local)) {
    if (Object.hasOwn(incoming, key)) {
      const incomingValue = incoming[key]
      if (isRecordValue(localValue) && isRecordValue(incomingValue)) {
        const nestedPeer = peer !== undefined && isRecordValue(peer[key]) ? peer[key] as Record<string, unknown> : undefined
        ops.push(...planSettingsOps(localValue, incomingValue, nestedPeer, [...prefix, key]))
      } else if (!jsonEqual(localValue, incomingValue)) {
        ops.push({ op: 'set', path: [...prefix, key], value: incomingValue })
      }
      continue
    }
    if (peer !== undefined && Object.hasOwn(peer, key)) {
      ops.push({ op: 'unset', path: [...prefix, key] })
    }
  }
  for (const [key, incomingValue] of Object.entries(incoming)) {
    if (Object.hasOwn(local, key)) continue
    ops.push({ op: 'set', path: [...prefix, key], value: incomingValue })
  }
  return ops
}

/** Whether a bundle source points at this machine's filesystem. */
function isLocalBundleSource(source: string | undefined): boolean {
  if (source === undefined || source === '') return false
  return /^(?:file:|link:|workspace:|portal:|\.{0,2}\/|[A-Za-z]:[\\/])/u.test(source)
}

/** Whether an MCP env value names a local path rather than a portable token. */
function looksLikePath(value: string): boolean {
  return /^(?:~|\/|[A-Za-z]:[\\/]|\\)/u.test(value)
}

/**
 * Fields that belong to one device's provider runtime, not to shared intent.
 * Mirrors `PROVIDER_LOCAL_FIELDS` in normalize.ts: `pool`/`credentialRef` bind
 * credentials this device owns and `models` is the catalog it fetched itself.
 */
const PROVIDER_LOCAL_FIELDS: ReadonlySet<string> = new Set(['pool', 'credentialRef', 'models'])

/**
 * Merge a synced provider value into the receiver's entry without erasing the
 * device-local runtime fields. Portable fields (displayName, apiKeyEnv, api,
 * baseURL, compat, headers, …) take the sender's value; `pool`,
 * `credentialRef`, and `models` stay local because a device's credentials and
 * fetched catalog cannot be transplanted. Nested portable objects merge field
 * by field so a partial synced object does not drop unaffected local settings.
 * @param local - the receiver's current profile, or undefined for a new route.
 * @param incoming - the decoded synced profile.
 * @returns the value to store.
 */
function mergeProviderProfile(local: Record<string, unknown>, incoming: unknown): unknown {
  const next = asRecord(incoming)
  if (next === undefined) return local
  const merged: Record<string, unknown> = { ...local }
  // A portable field the sender removed is a removal, not "keep the old one":
  // otherwise the receiver's projection differs from the sender's and the next
  // scan sees a phantom edit. Device-local routing/catalog fields are kept.
  for (const key of Object.keys(merged)) {
    if (PROVIDER_LOCAL_FIELDS.has(key)) continue
    if (!Object.hasOwn(next, key)) Reflect.deleteProperty(merged, key)
  }
  for (const [key, value] of Object.entries(next)) {
    if (PROVIDER_LOCAL_FIELDS.has(key)) continue
    const current = merged[key]
    const currentRecord = asRecord(current)
    const nextRecord = asRecord(value)
    merged[key] = currentRecord !== undefined && nextRecord !== undefined
      ? mergeProviderProfile(currentRecord, nextRecord)
      : value
  }
  return merged
}

/** Item-id prefix that distinguishes a credential reference from a record key. */
const REFERENCE_ITEM_PREFIX = 'ref:'

/** The wire item id for one credential reference. */
function referenceItemId(ref: string): string {
  return `${REFERENCE_ITEM_PREFIX}${ref}`
}

/** The reference named by a provider-keys item id, or undefined for a record. */
function referenceOfItem(itemId: string): string | undefined {
  return itemId.startsWith(REFERENCE_ITEM_PREFIX) ? itemId.slice(REFERENCE_ITEM_PREFIX.length) : undefined
}

/** Whether a raw name can be a credential reference (`apiKeyEnv` grammar). */
function isPortableReferenceName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
}

/**
 * The first credential reference a synced provider's pool can supply, in
 * identity order and only for enabled identities. Pool routing itself stays
 * device-local; this reads only the reference name it names.
 */
function firstPortablePoolReference(value: unknown): string | undefined {
  const pool = asRecord(asRecord(value)?.['pool'])
  const identities = Array.isArray(pool?.['identities']) ? pool['identities'] as readonly unknown[] : []
  for (const identity of identities) {
    const entry = asRecord(identity)
    if (entry === undefined || entry['enabled'] === false) continue
    const ref = entry['credentialRef']
    if (typeof ref === 'string' && isPortableReferenceName(ref)) return ref
  }
  return undefined
}

/**
 * When a provider arrives with a portable pool but the receiver has no pool of
 * its own, bind the pool's first portable reference as the single-key
 * `apiKeyEnv`. The pool structure itself is not imported (it is device-local
 * routing state), but the reference value now travels in provider-keys, so the
 * route is usable instead of keeping a pool-only profile with no credential
 * address on this device.
 * @param profile - the merged profile to edit in place.
 * @param local - the receiver's previous profile.
 * @param incoming - the synced profile.
 */
function bindProviderFallbackCredential(
  profile: Record<string, unknown>,
  local: Record<string, unknown>,
  incoming: unknown,
): void {
  const localPool = asRecord(local['pool'])
  const localIdentities = Array.isArray(localPool?.['identities']) ? localPool['identities'] as readonly unknown[] : []
  if (localIdentities.length > 0) return
  if (typeof profile['apiKeyEnv'] === 'string' && profile['apiKeyEnv'].length > 0) return
  const ref = firstPortablePoolReference(incoming)
  if (ref !== undefined) profile['apiKeyEnv'] = ref
}

/** Disabled placeholder for a command-based MCP server this device cannot run. */
function mcpPlaceholder(entry: Record<string, unknown>): Record<string, unknown> {
  return {
    ...typeof entry.serverName === 'string' ? { serverName: entry.serverName } : {},
    transport: 'stdio',
    command: '',
    args: [],
    cwd: '',
    env: {},
    url: '',
    headers: {},
    enabled: false,
    deviceLocal: true,
    note: 'configure on this device',
  }
}

/** Remove sync-only annotations before an MCP entry is stored through settings. */
function cleanMcpEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'deviceLocal' || key === 'note' || key === 'secretsOmitted' || key === 'deviceLocalEnv') continue
    out[key] = value
  }
  return out
}

/** One credential record read through the seam, typed for callers. */
export type SyncCredentialRecord = CredentialRecord
