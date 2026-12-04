/**
 * Selective sync engine.
 *
 * Per paired device and category the operator chooses `off | send | receive |
 * both` (default `off`). The engine keeps a content hash and version vector per
 * item in `connections/sync-state.json`, pushes local changes through the
 * paired peer channel, and applies remote changes through `settings.mutate`
 * (fenced, with retry) and the credentials record API — never a raw file write.
 *
 * Merge rules:
 * - additions and edits apply automatically when one side's vector dominates;
 * - concurrent edits on one item create a conflict and overwrite nothing;
 * - deletions never auto-apply: the receiver records a pending deletion and
 *   asks (Apply / Keep);
 * - a device-local pin blocks both directions and `Keep` pins the item.
 *
 * Keys travel only nested-AEAD sealed with the pair key, inside the already
 * sealed/HTTPS peer channel.
 *
 * @module @deepseek-ai/dsh-api-peer/connections/sync/engine
 */

import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PeerClient } from '../../client.ts'
import type { PeerDeviceName } from '../../types.ts'
import { open, seal, type SealedEnvelope } from '../crypto.ts'
import type { PairStore, PairView } from '../store.ts'
import { SyncStateStore } from './state.ts'
import { deleteSkillTree, readSkillTrees, writeSkillTree, type SkillRoots, type SkillTreeValue } from './skills.ts'
import {
  defaultModes,
  SYNC_CATEGORIES,
  type SealedValue,
  type SyncCategoryId,
  type SyncConflict,
  type SyncLogEntry,
  type SyncManifest,
  type SyncManifestCategory,
  type SyncManifestItem,
  type SyncMode,
  type SyncPairState,
  type SyncPairStatus,
  type SyncPendingDeletion,
  type SyncPinRow,
  type SyncPullRequest,
  type SyncPullValue,
  type SyncPushRequest,
  type SyncPushResult,
  type SyncPushValue,
  type SyncStateDocument,
  type SyncStatusValue,
  type SyncJson,
  type SyncWireItem,
  type VersionVector,
} from './types.ts'
import { compareVectors, hashValue, isSyncId, mergeVectors } from './vector.ts'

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
  readonly now?: () => number
  /** Extra log sink (state log always receives the row). */
  readonly log?: (level: SyncLogEntry['level'], message: string) => void
  /** Debounce for settings/credential-triggered pushes; default 3000 ms. */
  readonly pushDebounceMs?: number
  /** Periodic pull cadence; default 5 minutes. */
  readonly pullIntervalMs?: number
  /** Start periodic pulls immediately; tests disable it. */
  readonly autoStart?: boolean
  /** Roots scanned for the skills category; defaults to `$DSH_HOME/skills` when omitted. */
  readonly skills?: SkillRoots
  /** Receiver root for an applied skill tree; defaults to `$DSH_HOME/skills`. */
  readonly skillsRoot?: string
  /** Plugin/bundle manifest seam; a receiver installs asynchronously through it. */
  readonly bundles?: () => SyncBundles | undefined
  /** Test seam: command existence lookup for device-local MCP servers. */
  readonly commandExists?: (command: string) => boolean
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

/** Outcome of one incoming item. */
type ReceiveOutcome = 'applied' | 'ignored' | 'pinned' | 'conflict' | 'pending'

/** Current local value per category, keyed by item id; `undefined` = category unavailable. */
type LocalItems = Map<string, unknown>

/**
 * Selective sync engine. One instance owns the state file and the peer calls;
 * the Host service projects it, and `PeerService` gates the three peer methods
 * with pair bearer authentication.
 */
export class ConnectionsSyncEngine {
  private readonly state: SyncStateStore
  private readonly now: () => number
  private readonly debounceMs: number
  private readonly pullMs: number
  private readonly logSink: ((level: SyncLogEntry['level'], message: string) => void) | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private pushTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  /** Per-pair serialization: one pull/push chain at a time for each device. */
  private readonly chains = new Map<string, Promise<unknown>>()

  /**
   * @param deps - paths, seams, and pacing.
   */
  constructor(private readonly deps: SyncEngineDeps) {
    this.now = deps.now ?? Date.now
    this.debounceMs = deps.pushDebounceMs ?? 3_000
    this.pullMs = deps.pullIntervalMs ?? 5 * 60_000
    this.logSink = deps.log
    this.state = new SyncStateStore(deps.connectionsDir, () => deps.store.identity().deviceId, (message) => {
      this.logSink?.('warn', message)
    })
  }

  /** Start periodic pulls and the initial pull. Safe to call once. */
  start(): void {
    if (this.timer !== undefined || this.deps.autoStart === false) return
    this.timer = setInterval(() => {
      // Skills and bundle manifests have no settings event; a periodic
      // pull-then-push catches file changes on both sides.
      void this.pullAll().then(() => this.pushAll())
    }, this.pullMs)
    this.timer.unref?.()
    // Pull on connect: a running Host learns about an already-paired peer.
    void this.pullAll()
  }

  /** Stop timers; the state file stays. */
  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    if (this.pushTimer !== undefined) clearTimeout(this.pushTimer)
    this.timer = undefined
    this.pushTimer = undefined
  }

  /** Settings namespace changed; relevant namespaces schedule a debounced push. */
  onSettingsUpdated(ns: string): void {
    if (!SETTINGS_TRIGGERS.has(ns)) return
    this.schedulePush()
  }

  /** A credential record changed: provider/search key scopes schedule a debounced push. */
  onCredentialUpdated(key: string): void {
    if (!isKeyScope(scopeOf(key))) return
    this.schedulePush()
  }

  /** A new pair was accepted: pull immediately (pull-on-connect). */
  onPairAccepted(deviceId: string): void {
    void this.serialize(deviceId, () => this.pullFrom(deviceId)).catch(() => {})
  }

  private schedulePush(): void {
    if (this.disposed) return
    if (this.pushTimer !== undefined) clearTimeout(this.pushTimer)
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined
      void this.pushAll()
    }, this.debounceMs)
    this.pushTimer.unref?.()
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

  /** Public status: per-pair matrix, pins, and the last log rows. */
  status(): SyncStatusValue {
    const document = this.state.load()
    const pinKeys = Object.keys(document.pins).sort()
    const pairs: SyncPairStatus[] = this.deps.store.listPairs().map((pair) => {
      const state = document.pairs[pair.deviceId] ?? emptyPair()
      return {
        deviceId: pair.deviceId,
        name: pair.name,
        modes: { ...state.modes },
        withKeys: state.withKeys,
        withGrants: state.withGrants === true,
        pins: pinKeys,
        conflicts: state.conflicts.length,
        pending: state.pending.length,
        ...state.lastSyncAt === undefined ? {} : { lastSyncAt: state.lastSyncAt },
      }
    })
    return { deviceId: document.deviceId, pairs, pins: this.pinRows(document), log: [...document.log].slice(-50) }
  }

  /** Set one pair/category direction. */
  async setMode(deviceId: string, category: SyncCategoryId, mode: SyncMode): Promise<void> {
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    if (mode !== 'off' && mode !== 'send' && mode !== 'receive' && mode !== 'both') throw new Error(`unknown sync mode ${String(mode)}`)
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.modes[category] = mode
      this.log(document, 'info', `set ${category} ${mode} for ${deviceId}`)
    })
    if (mode !== 'off') this.schedulePush()
  }

  /** Enable/disable key transfer for one pair. */
  async setKeys(deviceId: string, enabled: boolean): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.withKeys = enabled
      this.log(document, 'warn', `${enabled ? 'enabled' : 'disabled'} provider keys for ${deviceId}`)
    })
    if (enabled) this.schedulePush()
  }

  /** Enable/disable standing permission grants for one pair. */
  async setGrants(deviceId: string, enabled: boolean): Promise<void> {
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.withGrants = enabled
      this.log(document, 'warn', `${enabled ? 'enabled' : 'disabled'} standing grants for ${deviceId}`)
    })
    this.schedulePush()
  }

  /** Pin one item locally ("this device only"). */
  async pin(category: SyncCategoryId, itemId: string): Promise<void> {
    if (!isSyncId(itemId)) throw new Error('pin needs a valid item id')
    await this.state.transact((document) => {
      document.pins[`${category}:${itemId}`] = true
      this.log(document, 'info', `pinned ${category}:${itemId}`)
    })
  }

  /** Remove a local pin. */
  async unpin(category: SyncCategoryId, itemId: string): Promise<void> {
    await this.state.transact((document) => {
      Reflect.deleteProperty(document.pins, `${category}:${itemId}`)
      this.log(document, 'info', `unpinned ${category}:${itemId}`)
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
    return devices.flatMap(device => (document.pairs[device]?.conflicts ?? []).map(conflict => ({ ...conflict })))
  }

  /** Pending deletions, optionally narrowed to one pair. */
  listPending(deviceId?: string): SyncPendingDeletion[] {
    const document = this.state.load()
    const devices = deviceId === undefined ? Object.keys(document.pairs) : [deviceId]
    return devices.flatMap(device => (document.pairs[device]?.pending ?? []).map(pending => ({ ...pending })))
  }

  /** Last 50 log rows. */
  listLog(): SyncLogEntry[] {
    return [...this.state.load().log].slice(-50)
  }

  /**
   * Resolve one conflict.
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
      if (choice === 'mine') {
        state.items[key] = {
          hash: hashValue(conflict.mine),
          vector: nextVector(document, mergeVectors(stored?.vector ?? {}, conflict.mineVector)),
          updatedAt: this.now(),
        }
        this.log(document, 'info', `conflict ${conflictIdValue}: kept mine`)
      } else if (choice === 'theirs') {
        await this.applyValue(conflict.category, conflict.itemId, conflict.theirs, state)
        state.items[key] = {
          hash: hashValue(conflict.theirs),
          vector: nextVector(document, mergeVectors(stored?.vector ?? {}, conflict.theirsVector)),
          updatedAt: this.now(),
        }
        this.log(document, 'info', `conflict ${conflictIdValue}: took theirs`)
      } else {
        if (conflict.category !== 'providers' && conflict.category !== 'groups') {
          throw new Error('keep-both is only meaningful for providers and model groups')
        }
        const itemId = await this.bothItemId(conflict.category, conflict.itemId, deviceId)
        await this.applyValue(conflict.category, itemId, conflict.theirs, state)
        state.items[itemKey(conflict.category, itemId)] = {
          hash: hashValue(conflict.theirs),
          vector: nextVector(document, conflict.theirsVector),
          updatedAt: this.now(),
        }
        this.log(document, 'info', `conflict ${conflictIdValue}: kept both as ${itemId}`)
      }
      state.conflicts = state.conflicts.filter(entry => entry.id !== conflictIdValue)
    })
    this.schedulePush()
  }

  /** Apply one pending deletion. */
  async applyDeletion(deviceId: string, pendingId: string): Promise<void> {
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      const index = state.pending.findIndex(entry => entry.id === pendingId)
      if (index < 0) throw new Error(`no pending deletion ${pendingId}`)
      const pending = state.pending[index] as SyncPendingDeletion
      await this.deleteValue(pending.category, pending.itemId)
      const key = itemKey(pending.category, pending.itemId)
      state.items[key] = {
        hash: hashValue(undefined),
        vector: nextVector(document, mergeVectors(state.items[key]?.vector ?? {}, pending.vector)),
        deleted: true,
        updatedAt: this.now(),
      }
      state.pending.splice(index, 1)
      this.log(document, 'info', `applied deletion ${pending.category}:${pending.itemId}`)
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
      state.items[key] = {
        hash: hashValue(current),
        vector: nextVector(document, mergeVectors(state.items[key]?.vector ?? {}, pending.vector)),
        updatedAt: this.now(),
      }
      state.pending.splice(index, 1)
      this.log(document, 'info', `kept (pinned) ${pending.category}:${pending.itemId}`)
    })
    this.schedulePush()
  }

  /** Pull then push for one pair, or every pair when omitted. */
  async syncNow(deviceId?: string): Promise<SyncStatusValue> {
    const devices = deviceId === undefined
      ? this.deps.store.listPairs().map(pair => pair.deviceId)
      : [deviceId]
    await Promise.all(devices.map(device => this.serialize(device, async () => {
      await this.pullFrom(device).catch((error: unknown) => this.logOnly('error', `pull ${device} failed: ${messageOf(error)}`))
      await this.pushTo(device).catch((error: unknown) => this.logOnly('error', `push ${device} failed: ${messageOf(error)}`))
    })))
    return this.status()
  }

  /** Pull from every paired device. */
  async pullAll(): Promise<void> {
    await Promise.all(this.deps.store.listPairs().map(pair =>
      this.serialize(pair.deviceId, async () => { await this.pullFrom(pair.deviceId).catch(() => {}) })))
  }

  /** Push to every paired device. */
  async pushAll(): Promise<void> {
    await Promise.all(this.deps.store.listPairs().map(pair =>
      this.serialize(pair.deviceId, async () => { await this.pushTo(pair.deviceId).catch(() => {}) })))
  }

  // ── Peer methods (called by PeerService after bearer auth) ───────────────

  /**
   * Serve `syncManifest`: hashes/vectors per category (never values).
   *
   * The scan runs on a detached copy of the persisted document, so a manifest
   * read never writes the state file. Only a pull/push commit persists the
   * scanned metadata.
   */
  async serveManifest(callerDeviceId: string): Promise<SyncManifest> {
    const document = structuredClone(this.state.load())
    const state = ensurePair(document, callerDeviceId)
    await this.scanLocal(document, state)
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
    return { deviceId: document.deviceId, categories }
  }

  /** Serve `syncPull`: values for requested ids, encrypted for key material. */
  async servePull(callerDeviceId: string, request: SyncPullRequest): Promise<SyncPullValue> {
    const category = request.category
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    const document = this.state.load()
    const state = ensurePair(document, callerDeviceId)
    if (state.modes[category] !== 'send' && state.modes[category] !== 'both') {
      return { category, items: [] }
    }
    if (category === 'provider-keys' && !state.withKeys) return { category, items: [] }
    const secret = this.deps.store.secretFor(callerDeviceId)
    if (secret === undefined) throw new Error('caller is not paired')
    const items: SyncWireItem[] = []
    for (const id of request.ids.slice(0, 500)) {
      if (!isSyncId(id)) continue
      const key = itemKey(category, id)
      if (document.pins[key] === true) continue
      const meta = state.items[key]
      if (meta === undefined) continue
      if (meta.deleted === true) {
        items.push({ id, hash: meta.hash, vector: meta.vector, deleted: true })
        continue
      }
      const value = await this.readValue(category, id, state)
      if (value === undefined) continue
      if (category === 'provider-keys') {
        items.push({ id, hash: meta.hash, vector: meta.vector, sealed: this.sealValue(secret.sealKey, category, id, value) })
      } else {
        items.push({ id, hash: meta.hash, vector: meta.vector, value: asJson(value) })
      }
    }
    return { category, items }
  }

  /** Serve `syncPush`: merge incoming items and answer one outcome per id. */
  async servePush(callerDeviceId: string, request: SyncPushRequest): Promise<SyncPushValue> {
    const category = request.category
    if (!SYNC_CATEGORIES.includes(category)) throw new Error(`unknown sync category ${String(category)}`)
    const secret = this.deps.store.secretFor(callerDeviceId)
    const results: SyncPushResult[] = []
    await this.state.transact(async (document) => {
      const state = ensurePair(document, callerDeviceId)
      if (state.modes[category] !== 'receive' && state.modes[category] !== 'both') {
        for (const item of request.items.slice(0, 500)) results.push({ id: item.id, outcome: 'ignored' })
        return
      }
      await this.scanLocal(document, state)
      for (const incoming of request.items.slice(0, 500)) {
        if (!isSyncId(incoming.id)) continue
        let value: unknown
        if (incoming.sealed !== undefined) {
          if (category !== 'provider-keys' || !state.withKeys || secret === undefined) {
            results.push({ id: incoming.id, outcome: 'ignored' })
            continue
          }
          try {
            value = this.openSealed(secret.sealKey, category, incoming.id, incoming.sealed)
          } catch {
            results.push({ id: incoming.id, outcome: 'error' })
            continue
          }
        } else {
          value = incoming.value
        }
        const outcome = await this.receiveItem(document, state, callerDeviceId, category, incoming, value)
        const meta = state.items[itemKey(category, incoming.id)]
        results.push({
          id: incoming.id,
          outcome,
          ...meta === undefined ? {} : { vector: meta.vector, hash: meta.hash },
          ...outcome === 'conflict' ? { theirs: asJson(await this.readValue(category, incoming.id, state)) } : {},
        })
      }
      state.lastSyncAt = this.now()
    })
    return { category, results }
  }

  // ── Pull / push ──────────────────────────────────────────────────────────

  /** Pull one pair's newer items. */
  async pullFrom(deviceId: string): Promise<void> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return
    if (this.state.load().pairs[deviceId] === undefined) return
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
    })
    const local = this.state.load().pairs[deviceId]
    if (local === undefined) return
    const manifest = await this.invoke<SyncManifest>(pair, 'syncManifest', undefined)
    for (const row of manifest.categories) {
      const mode = local.modes[row.category]
      if (mode !== 'receive' && mode !== 'both') continue
      if (row.mode !== 'send' && row.mode !== 'both') continue
      if (row.category === 'provider-keys' && !local.withKeys) continue
      const localState = this.state.load().pairs[deviceId] ?? emptyPair()
      const wanted = row.items.filter((item) => {
        const meta = localState.items[itemKey(row.category, item.id)]
        if (meta === undefined) return true
        const sameContent = meta.hash === item.hash && (meta.deleted === true) === (item.deleted === true)
        const order = compareVectors(meta.vector, item.vector)
        if (order === 'after' || order === 'equal') return false
        // Same content still needs a pull when the vectors differ: receiving it
        // merges the vectors and prevents a later concurrent-conflict false
        // positive on the next real edit.
        if (sameContent) return true
        return order === 'before' || order === 'concurrent'
      }).map(item => item.id)
      if (wanted.length === 0) continue
      const pulled = await this.invoke<SyncPullValue>(pair, 'syncPull', { category: row.category, ids: wanted })
      await this.ingest(deviceId, row.category, pulled.items)
    }
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.lastSyncAt = this.now()
    })
  }

  /** Push this device's newer items to one pair. */
  async pushTo(deviceId: string): Promise<void> {
    const pair = this.pairOf(deviceId)
    if (pair === undefined) return
    const snapshot = await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
      return { state: structuredClone(state), pins: { ...document.pins } }
    })
    const manifest = await this.invoke<SyncManifest>(pair, 'syncManifest', undefined)
    for (const row of manifest.categories) {
      const state = snapshot.state
      const mode = state.modes[row.category]
      if (mode !== 'send' && mode !== 'both') continue
      if (row.mode !== 'receive' && row.mode !== 'both') continue
      if (row.category === 'provider-keys' && !state.withKeys) continue
      const remote = new Map(row.items.map(item => [item.id, item]))
      const outgoing: SyncWireItem[] = []
      for (const [key, meta] of Object.entries(state.items)) {
        const parsed = splitKey(key)
        if (parsed === undefined || parsed.category !== row.category) continue
        if (snapshot.pins[key] === true) continue
        const peerItem = remote.get(parsed.itemId)
        if (peerItem !== undefined) {
          const order = compareVectors(meta.vector, peerItem.vector)
          if (order === 'before' || order === 'equal') continue
          const sameContent = peerItem.hash === meta.hash && (peerItem.deleted === true) === (meta.deleted === true)
          // Same content with a newer vector still travels: the receiver merges
          // the vectors and can clear a conflict that the content settles.
          if (sameContent && order !== 'after' && order !== 'concurrent') continue
        }
        const item: SyncWireItem = {
          id: parsed.itemId,
          hash: meta.hash,
          vector: meta.vector,
          ...meta.deleted === true ? { deleted: true } : {},
        }
        if (meta.deleted !== true) {
          const value = await this.readValue(row.category, parsed.itemId, state)
          if (value === undefined) continue
          if (row.category === 'provider-keys') {
            const secret = this.deps.store.secretFor(deviceId)
            if (secret === undefined) continue
            outgoing.push({ ...item, sealed: this.sealValue(secret.sealKey, row.category, parsed.itemId, value) })
            continue
          }
          outgoing.push({ ...item, value: asJson(value) })
          continue
        }
        outgoing.push(item)
      }
      if (outgoing.length === 0) continue
      const pushed = await this.invoke<SyncPushValue>(pair, 'syncPush', { category: row.category, items: outgoing })
      await this.applyPushResults(deviceId, row.category, outgoing, pushed.results)
    }
    await this.state.transact((document) => {
      const state = ensurePair(document, deviceId)
      state.lastSyncAt = this.now()
    })
  }

  private async ingest(deviceId: string, category: SyncCategoryId, items: readonly SyncWireItem[]): Promise<void> {
    const secret = this.deps.store.secretFor(deviceId)
    await this.state.transact(async (document) => {
      const state = ensurePair(document, deviceId)
      await this.scanLocal(document, state)
      for (const item of items) {
        let value: unknown
        if (item.sealed !== undefined) {
          if (category !== 'provider-keys' || !state.withKeys || secret === undefined) continue
          try {
            value = this.openSealed(secret.sealKey, category, item.id, item.sealed)
          } catch {
            this.log(document, 'warn', `refused sealed ${category}:${item.id}`)
            continue
          }
        } else {
          value = item.value
        }
        await this.receiveItem(document, state, deviceId, category, item, value)
      }
    })
  }

  private async applyPushResults(
    deviceId: string,
    category: SyncCategoryId,
    outgoing: readonly SyncWireItem[],
    results: readonly SyncPushResult[],
  ): Promise<void> {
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
        if (result.outcome === 'conflict') {
          const id = conflictId(deviceId, category, result.id)
          if (state.conflicts.some(conflict => conflict.id === id)) continue
          state.conflicts.push({
            id,
            category,
            itemId: result.id,
            deviceId,
            mine: asJson(category === 'provider-keys' ? mineValues.get(result.id) : item.value),
            theirs: asJson(result.theirs),
            mineVector: current?.vector ?? item.vector,
            theirsVector: result.vector ?? item.vector,
            at: this.now(),
          })
          // Keep the receiver's vector so we do not immediately resend the same
          // losing edit; the conflict row is the only pending action.
          if (current === undefined) {
            state.items[key] = { hash: result.hash ?? item.hash, vector: result.vector ?? item.vector, updatedAt: this.now() }
          }
          continue
        }
        if (result.outcome === 'pending') continue
        if (result.outcome === 'applied') {
          state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === result.id))
        }
        if (result.vector !== undefined || result.hash !== undefined) {
          const meta = current ?? { hash: item.hash, vector: item.vector, updatedAt: this.now() }
          state.items[key] = {
            ...meta,
            ...result.hash === undefined ? {} : { hash: result.hash },
            ...result.vector === undefined ? {} : { vector: mergeVectors(meta.vector, result.vector) },
            updatedAt: this.now(),
          }
        }
      }
    })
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
    const stored = state.items[key]
    const order = stored === undefined ? 'before' as const : compareVectors(stored.vector, incoming.vector)
    if (incoming.deleted === true) {
      if (stored === undefined || stored.deleted === true) return 'ignored'
      if (order === 'after' || order === 'equal') return 'ignored'
      // A deletion supersedes an edit conflict: there is no peer value left to
      // keep, and the pending deletion is the operator's only decision.
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      const pendingId = conflictId(deviceId, category, incoming.id)
      if (state.pending.some(entry => entry.id === pendingId)) return 'pending'
      state.pending.push(pendingOf(deviceId, category, incoming.id, incoming.vector, this.now()))
      this.log(document, 'warn', `pending deletion ${category}:${incoming.id} from ${deviceId}`)
      return 'pending'
    }
    if (order === 'after' || order === 'equal') return 'ignored'
    // Identical content edited concurrently is already converged: merge the
    // vectors without asking the operator anything.
    if (stored !== undefined && stored.hash === incoming.hash) {
      state.items[key] = { ...stored, vector: mergeVectors(stored.vector, incoming.vector), updatedAt: this.now() }
      state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
      return 'ignored'
    }
    if (order === 'concurrent') {
      const mine = await this.readValue(category, incoming.id, state)
      const id = conflictId(deviceId, category, incoming.id)
      if (state.conflicts.some(conflict => conflict.id === id)) return 'conflict'
      state.conflicts.push({
        id,
        category,
        itemId: incoming.id,
        deviceId,
        mine: asJson(mine),
        theirs: asJson(value),
        mineVector: stored?.vector ?? {},
        theirsVector: incoming.vector,
        at: this.now(),
      })
      this.log(document, 'warn', `conflict ${category}:${incoming.id} with ${deviceId}`)
      return 'conflict'
    }
    await this.applyValue(category, incoming.id, value, state)
    state.items[key] = {
      hash: incoming.hash,
      vector: mergeVectors(stored?.vector ?? {}, incoming.vector),
      updatedAt: this.now(),
    }
    state.conflicts = state.conflicts.filter(conflict => !(conflict.category === category && conflict.itemId === incoming.id))
    this.log(document, 'info', `applied ${category}:${incoming.id} from ${deviceId}`)
    return 'applied'
  }

  /** Detect local additions, edits, and deletions and bump their vectors. */
  private async scanLocal(document: SyncStateDocument, state: SyncPairState): Promise<void> {
    for (const category of SYNC_CATEGORIES) {
      if (category === 'provider-keys' && !state.withKeys) continue
      const current = category === 'provider-keys'
        ? await this.localKeyItems()
        : await this.localItems(category, state)
      if (current === undefined) continue
      for (const [id, value] of current) {
        const key = itemKey(category, id)
        const hash = hashValue(value)
        const stored = state.items[key]
        if (stored === undefined) {
          state.items[key] = { hash, vector: nextVector(document, {}), updatedAt: this.now() }
        } else if (stored.hash !== hash || stored.deleted === true) {
          state.items[key] = { hash, vector: nextVector(document, stored.vector), updatedAt: this.now() }
        }
      }
      for (const [key, meta] of Object.entries(state.items)) {
        const parsed = splitKey(key)
        if (parsed === undefined || parsed.category !== category) continue
        if (meta.deleted === true) continue
        if (category === 'permissions' && parsed.itemId === 'grants' && state.withGrants !== true) continue
        if (current.has(parsed.itemId)) continue
        state.items[key] = { ...meta, deleted: true, vector: nextVector(document, meta.vector), updatedAt: this.now() }
      }
    }
  }

  /** Enumerate credential records that carry provider/search keys. */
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
    return items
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
        return Object.keys(picked).length === 0 ? new Map() : new Map([['default', picked]])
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
        return prefixedEntries(value, ['roles', 'personas'])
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

  /** Current local item value (including credential records). */
  private async readValue(category: SyncCategoryId, itemId: string, state?: SyncPairState): Promise<unknown> {
    if (category === 'provider-keys') {
      const credentials = this.deps.credentials?.()
      if (credentials === undefined) return undefined
      try { return await credentials.readRecord(itemId as never) } catch { return undefined }
    }
    return (await this.localItems(category, state))?.get(itemId)
  }

  /** Apply one remote value through the owning API. */
  private async applyValue(category: SyncCategoryId, itemId: string, value: unknown, _state?: SyncPairState): Promise<void> {
    if (category === 'provider-keys') {
      const credentials = this.deps.credentials?.()
      if (credentials === undefined) throw new Error('credentials service is not mounted')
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
      case 'providers':
        await this.mutate(settings, PROVIDER_NS, [{ op: 'set', path: ['providers', itemId], value }])
        return
      case 'groups':
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: ['chains', itemId], value }])
        return
      case 'catalog':
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: [itemId], value }])
        return
      case 'search':
        await this.mutate(settings, WEB_NS, Object.entries(asRecord(value) ?? {}).map(([field, fieldValue]) => ({
          op: 'set' as const, path: [field], value: fieldValue,
        })))
        return
      case 'default-model': {
        const fields = asRecord(value) ?? {}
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
        await this.mutate(settings, ORCH_NS, [{ op: 'set', path: [parsed.prefix, parsed.id], value }])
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
        const fields = filteredFields(asRecord(value) ?? {}, itemId === 'parameters' ? ORCH_NS : itemId)
        const ops: SyncPathOp[] = itemId === 'parameters'
          ? Object.entries(fields).map(([field, fieldValue]) => ({ op: 'set' as const, path: ['parameters', field], value: fieldValue }))
          : Object.entries(fields).map(([field, fieldValue]) => ({ op: 'set' as const, path: [field], value: fieldValue }))
        await this.mutate(settings, itemId === 'parameters' ? ORCH_NS : itemId, ops)
        return
      }
    }
  }

  /** Remove one item through the owning API. */
  private async deleteValue(category: SyncCategoryId, itemId: string): Promise<void> {
    if (category === 'provider-keys') {
      const credentials = this.deps.credentials?.()
      if (credentials === undefined) throw new Error('credentials service is not mounted')
      await credentials.deleteRecord(itemId as never)
      return
    }
    if (category === 'skills') {
      deleteSkillTree(this.skillsRoot(), itemId)
      return
    }
    const settings = this.deps.settings?.()
    if (settings === undefined) throw new Error('settings service is not mounted')
    const op = (path: readonly string[]): SyncPathOp => ({ op: 'unset', path })
    switch (category) {
      case 'providers': await this.mutate(settings, PROVIDER_NS, [op(['providers', itemId])]); return
      case 'groups': await this.mutate(settings, ORCH_NS, [op(['chains', itemId])]); return
      case 'catalog': await this.mutate(settings, ORCH_NS, [op([itemId])]); return
      case 'search': await this.mutate(settings, WEB_NS, [op(['searchProvider']), op(['fetchProvider'])]); return
      case 'default-model':
        await this.mutate(settings, DEFAULT_MODEL_NS, (['provider', 'model', 'chain', 'reasoningEffort'] as const).map(field => op([field])))
        return
      case 'mcp':
        await this.mutate(settings, ORCH_NS, [op(['mcpServers', itemId]), op(['capabilities', 'mcp', itemId])])
        return
      case 'roles': {
        const parsed = splitPrefixed(itemId, ['roles', 'personas'])
        if (parsed === undefined) return
        await this.mutate(settings, ORCH_NS, [op([parsed.prefix, parsed.id])])
        return
      }
      case 'councils': await this.mutate(settings, ORCH_NS, [op(['councils', itemId])]); return
      case 'presets': await this.mutate(settings, PRESET_NS, [op([itemId])]); return
      case 'tool-groups': {
        const parsed = splitPrefixed(itemId, ['groups', 'seats'])
        if (parsed === undefined) return
        await this.mutate(settings, ORCH_NS, [op(['toolGroups', parsed.prefix, parsed.id])])
        return
      }
      case 'permissions': await this.mutate(settings, ORCH_NS, [op(['permissions', itemId])]); return
      case 'settings': {
        if (itemId === 'parameters') {
          const parameters = recordField(this.namespace(ORCH_NS) ?? {}, 'parameters') ?? {}
          await this.mutate(settings, ORCH_NS, Object.keys(parameters).map(key => op(['parameters', key])))
          return
        }
        const current = filteredNamespace(settings, itemId) ?? {}
        await this.mutate(settings, itemId, Object.keys(current).map(key => op([key])))
        return
      }
    }
  }

  /** Install or enable one bundle for this OS without blocking the sync call. */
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
    // Defer past the caller's state lock: the install and its log entry must
    // never nest inside the transaction that accepted the manifest.
    setTimeout(() => {
      void (async () => {
        try {
          const list = await bundles.listBundles()
          const existing = list.find(bundle => bundle.name === id)
          if (existing?.installed === true) {
            if (record.enabled === true && existing.enabled !== true) await bundles.setBundleEnabled(id, true)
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

  /** Fenced settings write with conflict re-read and retry. */
  private async mutate(settings: SyncSettings, ns: string, ops: readonly SyncPathOp[]): Promise<void> {
    let attempt = 0
    for (;;) {
      const view = settings.describeNamespace(ns)
      try {
        await settings.mutate(ns, ops, view?.revision)
        return
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (attempt >= 3 || (code !== 'SETTINGS_CONFLICT' && code !== 'settings/conflict')) throw error
        attempt += 1
      }
    }
  }

  /** Pick a free id for keep-both. */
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
    return this.deps.store.listPairs().find(pair => pair.deviceId === deviceId)
  }

  private async invoke<T>(pair: PairView, method: string, args: unknown): Promise<T> {
    if (this.deps.invoke !== undefined) return await this.deps.invoke(pair, method, args) as T
    const secret = this.deps.store.secretFor(pair.deviceId)
    const endpoint = pair.endpoints[0]?.url
    if (secret === undefined || endpoint === undefined) throw new Error(`pair ${pair.deviceId} has no usable endpoint`)
    const identity = this.deps.store.identity()
    const plain = endpoint.startsWith('http:')
    const client = new PeerClient({
      endpoint,
      device: identity.deviceId as PeerDeviceName,
      outboundToken: secret.outboundToken,
      ...(plain ? { seal: { pairId: identity.deviceId, sealKey: secret.sealKey } } : {}),
      ...this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch },
    })
    return await client.invoke<T>(method, args)
  }

  private sealValue(sealKey: string, category: SyncCategoryId, itemId: string, value: unknown): SealedValue {
    const envelope: SealedEnvelope = seal(sealKey, JSON.stringify(value), `${KEY_AAD}:${category}:${itemId}`, this.now())
    return { v: 1, nonce: envelope.nonce, ts: envelope.ts, ciphertext: envelope.ciphertext }
  }

  private openSealed(sealKey: string, category: SyncCategoryId, itemId: string, sealed: SealedValue): unknown {
    return JSON.parse(open(sealKey, sealed as SealedEnvelope, `${KEY_AAD}:${category}:${itemId}`).toString('utf8')) as unknown
  }

  private pinRows(document: SyncStateDocument): SyncPinRow[] {
    return Object.keys(document.pins).sort().flatMap((key) => {
      const parsed = splitKey(key)
      return parsed === undefined ? [] : [{ category: parsed.category, itemId: parsed.itemId, key }]
    })
  }

  private log(document: SyncStateDocument, level: SyncLogEntry['level'], message: string): void {
    this.state.appendLog(document, level, message, this.now())
    this.logSink?.(level, message)
  }

  private logOnly(level: SyncLogEntry['level'], message: string): void {
    void this.state.transact((document) => { this.log(document, level, message) }).catch(() => {})
  }
}

function emptyPair(): SyncPairState {
  return { modes: defaultModes(), withKeys: false, items: {}, conflicts: [], pending: [] }
}

function ensurePair(document: SyncStateDocument, deviceId: string): SyncPairState {
  const existing = document.pairs[deviceId]
  if (existing !== undefined) return existing
  const created = emptyPair()
  document.pairs[deviceId] = created
  return created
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

function pendingOf(deviceId: string, category: SyncCategoryId, itemId: string, vector: VersionVector, at: number): SyncPendingDeletion {
  return { id: `${deviceId}:${category}:${itemId}`, category, itemId, deviceId, vector, at }
}

/** Increment the document counter and stamp the local device's next vector entry. */
function nextVector(document: SyncStateDocument, base: VersionVector): VersionVector {
  document.counter += 1
  return { ...base, [document.deviceId]: document.counter }
}

function recordField(value: Record<string, unknown>, field: string): Record<string, unknown> | undefined {
  const entry = value[field]
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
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
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (DEVICE_FIELDS.has(key) || scoped.includes(key)) continue
    out[key] = entry
  }
  return out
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
