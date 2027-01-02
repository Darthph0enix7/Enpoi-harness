/** State and actions for the Connections → Sync section. */
import { createSnapshotStore, sameJsonValue, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ConnectionsSyncCategory,
  ConnectionsSyncConflict,
  ConnectionsSyncLog,
  ConnectionsEvent,
  ConnectionsSyncMode,
  ConnectionsSyncPair,
  ConnectionsSyncPending,
  ConnectionsSyncPin,
  ConnectionsSyncRunReport,
  ConnectionsSyncStatus,
} from '@deepseek-ai/dsh-connections-contract'

/** Every category, in display order (the bulk switch applies to all of them). */
const ALL_CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]

/** Generated owner-authenticated `connections.sync.*` methods. */
export interface ConnectionsSyncApi {
  'sync.status'(): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setMode'(request: { deviceId: string; category: ConnectionsSyncCategory; mode: ConnectionsSyncMode }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setModes'?(request: { deviceId: string; mode: ConnectionsSyncMode }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setKeys'(request: { deviceId: string; enabled: boolean }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setGrants'(request: { deviceId: string; enabled: boolean }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setAutoApplyDeletions'(request: { deviceId: string; enabled: boolean }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setAskOnSimultaneousEdits'?(request: { deviceId: string; enabled: boolean }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.pin'(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<RemoteResult<readonly ConnectionsSyncPin[]>>
  'sync.unpin'(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<RemoteResult<readonly ConnectionsSyncPin[]>>
  'sync.pins'(): Promise<RemoteResult<readonly ConnectionsSyncPin[]>>
  'sync.conflicts'(request?: { deviceId?: string }): Promise<RemoteResult<readonly ConnectionsSyncConflict[]>>
  'sync.resolve'(request: { deviceId: string; id: string; choice: 'mine' | 'theirs' | 'both' }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.undo'?(request: { deviceId: string; category: ConnectionsSyncCategory; itemId: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.pending'(request?: { deviceId?: string }): Promise<RemoteResult<readonly ConnectionsSyncPending[]>>
  'sync.pendingFor'(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<RemoteResult<readonly ConnectionsSyncPending[]>>
  'sync.applyDeletion'(request: { deviceId: string; id: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.keepDeletion'(request: { deviceId: string; id: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.cancel'(request?: { deviceId?: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.report'(request?: { deviceId?: string }): Promise<RemoteResult<ConnectionsSyncRunReport | null>>
  'sync.now'(request?: { deviceId?: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.log'(): Promise<RemoteResult<readonly ConnectionsSyncLog[]>>
  /** One-time initial sync for a fresh pair (2.8 Host; absent on older Hosts). */
  'sync.setup'?(request: { pairId: string; strategy: ConnectionsSyncSetupStrategy; categories?: readonly ConnectionsSyncCategory[] }): Promise<RemoteResult<ConnectionsSyncStatus>>
}

/** How the first sync with a new device establishes the shared baseline. */
export type ConnectionsSyncSetupStrategy = 'adopt-theirs' | 'send-mine' | 'merge'

/** Section state. */
export interface ConnectionsSyncState {
  status: ConnectionsSyncStatus | null
  conflicts: readonly ConnectionsSyncConflict[]
  pending: readonly ConnectionsSyncPending[]
  pins: readonly ConnectionsSyncPin[]
  log: readonly ConnectionsSyncLog[]
  report: ConnectionsSyncRunReport | null
  phase: 'loading' | 'ready' | 'error'
  busy: boolean
  notice: string | null
  /** Per-item actions in flight (conflict/deletion id → what was pressed). */
  working: Readonly<Record<string, string>>
  /** Per-item failures shown on that row only. */
  itemErrors: Readonly<Record<string, string>>
}

/** Registration-side face injected into the slot. */
export interface ConnectionsSyncFace {
  readonly hooks: { sync: SnapshotStore<ConnectionsSyncState> }
  readonly load: () => void
  readonly setMode: (pair: ConnectionsSyncPair, category: ConnectionsSyncCategory, mode: ConnectionsSyncMode) => void
  readonly setModes: (pair: ConnectionsSyncPair, mode: ConnectionsSyncMode) => void
  readonly undo: (deviceId: string, category: ConnectionsSyncCategory, itemId: string) => void
  readonly setKeys: (pair: ConnectionsSyncPair, enabled: boolean) => void
  readonly setGrants: (pair: ConnectionsSyncPair, enabled: boolean) => void
  readonly setAutoApply: (pair: ConnectionsSyncPair, enabled: boolean) => void
  readonly setAskEdits: (pair: ConnectionsSyncPair, enabled: boolean) => void
  readonly syncNow: (deviceId?: string) => void
  readonly cancel: (deviceId?: string) => void
  readonly pin: (category: ConnectionsSyncCategory, itemId: string) => void
  readonly unpin: (category: ConnectionsSyncCategory, itemId: string) => void
  readonly resolve: (deviceId: string, id: string, choice: 'mine' | 'theirs' | 'both') => void
  readonly applyDeletion: (deviceId: string, id: string) => void
  readonly keepDeletion: (deviceId: string, id: string) => void
  readonly dismiss: () => void
  readonly setup: (deviceId: string, strategy: ConnectionsSyncSetupStrategy) => void
}

/** Owns the section reads and writes; one instance per open page. */
export class ConnectionsSyncController {
  readonly store = createSnapshotStore<ConnectionsSyncState>({
    status: null, conflicts: [], pending: [], pins: [], log: [], report: null, phase: 'loading', busy: false, notice: null,
    working: {}, itemErrors: {},
  })
  private timer: ReturnType<typeof setTimeout> | undefined
  private live = true
  /** The Sync section mounted at least once; before that, polling is wasted. */
  private started = false

  /** @param api - generated `connections` namespace with `sync.*` methods. */
  constructor(private readonly api: ConnectionsSyncApi) {}

  /**
   * Read once, then poll while the section is open. Idempotent: a later mount
   * (or pair-change refresh) reads immediately without adding a second loop.
   */
  start(): void {
    this.started = true
    void this.load()
    this.schedule(0)
  }

  /** Stop the timer and ignore late replies. */
  dispose(): void {
    this.live = false
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  /**
   * Apply one forwarded `connections/sync-progress` event.
   *
   * The event updates the affected pair's live run state immediately, so the
   * progress line and the cancel affordance appear without waiting for the
   * poll. A terminal phase still triggers an authoritative read so counters,
   * conflicts and pending rows converge; while a run is active the poll is the
   * fallback for a dropped event.
   * @param event - the forwarded pair id and run snapshot.
   */
  consumeProgress(event: ConnectionsEvent): void {
    if (!this.live) return
    const run = event.run
    if (run === undefined || event.deviceId === undefined) return
    this.store.update((state) => {
      if (state.status === null) return
      state.status = {
        ...state.status,
        pairs: state.status.pairs.map(pair => pair.deviceId === event.deviceId
          ? { ...pair, runState: run, lastSyncAt: run.updatedAt }
          : pair),
      }
      // Do not drive the action lock from a progress event: a dropped
      // terminal event would leave Resolve/Sync permanently disabled. The
      // runState itself is what the page renders as progress.
    })
    if (isRunActive(run.phase)) this.schedule(1_000)
    else void this.load()
  }

  /** Bind stable actions for slot injection. */
  inject(): ConnectionsSyncFace {
    return {
      hooks: { sync: this.store },
      // Mounting the section is what turns polling on: no six-endpoint read
      // every 12 s for a user who never opens Connections.
      load: () => { this.start() },
      setMode: (pair, category, mode) => { void this.setMode(pair, category, mode) },
      setModes: (pair, mode) => { void this.setModes(pair, mode) },
      undo: (deviceId, category, itemId) => { void this.undo(deviceId, category, itemId) },
      setKeys: (pair, enabled) => { void this.setKeys(pair, enabled) },
      setGrants: (pair, enabled) => { void this.setGrants(pair, enabled) },
      setAutoApply: (pair, enabled) => { void this.setAutoApply(pair, enabled) },
      setAskEdits: (pair, enabled) => { void this.setAskEdits(pair, enabled) },
      syncNow: (deviceId) => { void this.syncNow(deviceId) },
      cancel: (deviceId) => { void this.cancel(deviceId) },
      pin: (category, itemId) => { void this.pin(category, itemId) },
      unpin: (category, itemId) => { void this.unpin(category, itemId) },
      resolve: (deviceId, id, choice) => { void this.resolve(deviceId, id, choice) },
      applyDeletion: (deviceId, id) => { void this.applyDeletion(deviceId, id) },
      keepDeletion: (deviceId, id) => { void this.keepDeletion(deviceId, id) },
      dismiss: () => { this.store.update((state) => { state.notice = null }) },
      setup: (deviceId, strategy) => { void this.setup(deviceId, strategy) },
    }
  }

  private schedule(ms: number): void {
    if (!this.live || !this.started) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.load()
    }, ms)
  }

  /** Refresh the whole section. */
  async load(): Promise<void> {
    try {
      const [status, conflicts, pending, pins, log, report] = await Promise.all([
        this.api['sync.status'](), this.api['sync.conflicts'](), this.api['sync.pending'](),
        this.api['sync.pins'](), this.api['sync.log'](), this.api['sync.report'](),
      ])
      if (!this.live) return
      if (status.ok) {
        const next = {
          status: status.value,
          conflicts: conflicts.ok ? conflicts.value : [] as readonly ConnectionsSyncConflict[],
          pending: pending.ok ? pending.value : [] as readonly ConnectionsSyncPending[],
          pins: pins.ok ? pins.value : [] as readonly ConnectionsSyncPin[],
          log: log.ok ? log.value : [] as readonly ConnectionsSyncLog[],
          report: report.ok ? report.value : null,
        }
        const current = this.store.getSnapshot()
        // The fallback poll returns the same section most of the time; fold an
        // unchanged read into a no-op so the 12 s timer cannot re-render the
        // open section (and jump its scroll position) while it sits idle.
        const unchanged = current.phase === 'ready'
          && sameJsonValue(current.status, next.status)
          && sameJsonValue(current.conflicts, next.conflicts)
          && sameJsonValue(current.pending, next.pending)
          && sameJsonValue(current.pins, next.pins)
          && sameJsonValue(current.log, next.log)
          && sameJsonValue(current.report, next.report)
        if (!unchanged) {
          this.store.update((state) => {
            state.status = next.status
            state.conflicts = next.conflicts
            state.pending = next.pending
            state.pins = next.pins
            state.log = next.log
            state.report = next.report
            state.phase = 'ready'
          })
        }
      } else {
        this.store.update((state) => {
          if (state.status === null) state.phase = 'error'
          state.notice = errorText(status.error)
        })
      }
    } catch (error) {
      if (!this.live) return
      this.store.update((state) => {
        if (state.status === null) state.phase = 'error'
        state.notice = errorText(error)
      })
    }
    const active = this.store.getSnapshot().status?.pairs.some(pair => isRunActive(pair.runState?.phase)) === true
    this.schedule(active ? 1_000 : 12_000)
  }

  private async write(run: () => Promise<RemoteResult<ConnectionsSyncStatus>>, notice: string, failure: string): Promise<void> {
    this.store.update((state) => { state.busy = true; state.notice = null })
    try {
      const result = await run()
      if (!this.live) return
      this.store.update((state) => {
        state.busy = false
        if (result.ok) {
          state.status = result.value
          state.notice = notice
        } else {
          // Never swallow a resolve/apply failure: the operator sees the code
          // and message instead of a spinner that silently reverted.
          state.notice = `${failure}: ${errorText(result.error)}`
        }
      })
      await this.load()
    } catch (error) {
      if (this.live) this.store.update((state) => { state.busy = false; state.notice = `${failure}: ${errorText(error)}` })
    }
  }

  async setMode(pair: ConnectionsSyncPair, category: ConnectionsSyncCategory, mode: ConnectionsSyncMode): Promise<void> {
    await this.write(() => this.api['sync.setMode']({ deviceId: pair.deviceId, category, mode }), `${category} → ${mode}`, 'Could not change direction')
  }

  async setModes(pair: ConnectionsSyncPair, mode: ConnectionsSyncMode): Promise<void> {
    const call = this.api['sync.setModes']
    if (call === undefined) {
      // Fall back to one call per category on an older Host. Provider keys are
      // never turned on in bulk; `off` clears keys and grants on both sides.
      const categories = mode === 'off'
        ? ALL_CATEGORIES
        : ALL_CATEGORIES.filter(category => category !== 'provider-keys')
      for (const category of categories) await this.setMode(pair, category, mode)
      if (mode === 'off') {
        await this.setKeys(pair, false)
        await this.setGrants(pair, false)
      }
      return
    }
    await this.write(() => call.call(this.api, { deviceId: pair.deviceId, mode }), `all categories → ${mode}`, 'Could not change all directions')
  }

  async setKeys(pair: ConnectionsSyncPair, enabled: boolean): Promise<void> {
    await this.write(() => this.api['sync.setKeys']({ deviceId: pair.deviceId, enabled }), enabled ? 'keys on' : 'keys off', 'Could not change keys')
  }

  async setGrants(pair: ConnectionsSyncPair, enabled: boolean): Promise<void> {
    await this.write(() => this.api['sync.setGrants']({ deviceId: pair.deviceId, enabled }), enabled ? 'grants on' : 'grants off', 'Could not change grants')
  }

  async setAutoApply(pair: ConnectionsSyncPair, enabled: boolean): Promise<void> {
    await this.write(() => this.api['sync.setAutoApplyDeletions']({ deviceId: pair.deviceId, enabled }), enabled ? 'auto-apply deletions on' : 'auto-apply deletions off', 'Could not change deletion policy')
  }

  async setAskEdits(pair: ConnectionsSyncPair, enabled: boolean): Promise<void> {
    const call = this.api['sync.setAskOnSimultaneousEdits']
    if (call === undefined) return
    await this.write(() => call.call(this.api, { deviceId: pair.deviceId, enabled }), enabled ? 'ask on simultaneous edits on' : 'ask on simultaneous edits off', 'Could not change review policy')
  }

  async syncNow(deviceId?: string): Promise<void> {
    await this.write(() => this.api['sync.now'](deviceId === undefined ? {} : { deviceId }), 'sync finished', 'Sync failed')
  }

  async cancel(deviceId?: string): Promise<void> {
    await this.write(() => this.api['sync.cancel'](deviceId === undefined ? {} : { deviceId }), 'sync cancelled', 'Could not cancel')
  }

  async pin(category: ConnectionsSyncCategory, itemId: string): Promise<void> {
    await this.api['sync.pin']({ category, itemId })
    await this.load()
  }

  async unpin(category: ConnectionsSyncCategory, itemId: string): Promise<void> {
    await this.api['sync.unpin']({ category, itemId })
    await this.load()
  }

  async resolve(deviceId: string, id: string, choice: 'mine' | 'theirs' | 'both'): Promise<void> {
    await this.itemAction(id, choice, () => this.api['sync.resolve']({ deviceId, id, choice }))
  }

  async applyDeletion(deviceId: string, id: string): Promise<void> {
    await this.itemAction(id, 'apply', () => this.api['sync.applyDeletion']({ deviceId, id }))
  }

  /** Undo the last incoming change applied to one item (from the activity row). */
  async undo(deviceId: string, category: ConnectionsSyncCategory, itemId: string): Promise<void> {
    const call = this.api['sync.undo']
    if (call === undefined) {
      this.store.update((state) => { state.notice = 'Undo needs a newer Host. Update this device.' })
      return
    }
    await this.write(() => call.call(this.api, { deviceId, category, itemId }), 'change undone', 'Could not undo')
  }

  /**
   * One row's action: only that row shows a spinner, the others stay usable,
   * a success removes the row at once, a failure (or 30 s without an answer)
   * shows on that row and leaves it actionable again.
   */
  private async itemAction(id: string, label: string, run: () => Promise<RemoteResult<ConnectionsSyncStatus>>): Promise<void> {
    if (this.store.getSnapshot().working[id] !== undefined) return
    this.store.update((state) => {
      state.working = { ...state.working, [id]: label }
      state.itemErrors = Object.fromEntries(Object.entries(state.itemErrors).filter(([key]) => key !== id))
    })
    const finish = (error?: string): void => {
      if (!this.live) return
      this.store.update((state) => {
        state.working = Object.fromEntries(Object.entries(state.working).filter(([key]) => key !== id))
        if (error === undefined) {
          state.conflicts = state.conflicts.filter(item => item.id !== id)
          state.pending = state.pending.filter(item => item.id !== id)
        } else {
          state.itemErrors = { ...state.itemErrors, [id]: error }
        }
      })
    }
    try {
      const result = await Promise.race([
        run(),
        new Promise<never>((_, reject) => { setTimeout(() => { reject(new Error('No answer from this device after 30 s')) }, 30_000) }),
      ])
      if (result.ok) {
        if (this.live) this.store.update((state) => { state.status = result.value })
        finish()
      } else {
        finish(errorText(result.error))
      }
    } catch (error) {
      finish(errorText(error))
    }
    void this.load()
  }

  async setup(deviceId: string, strategy: ConnectionsSyncSetupStrategy): Promise<void> {
    const call = this.api['sync.setup']
    if (call === undefined) {
      this.store.update((state) => { state.notice = 'Initial sync needs a newer Host. Update this device.' })
      return
    }
    await this.write(() => call.call(this.api, { pairId: deviceId, strategy }), 'initial sync started', 'Could not start initial sync')
  }

  async keepDeletion(deviceId: string, id: string): Promise<void> {
    await this.itemAction(id, 'keep', () => this.api['sync.keepDeletion']({ deviceId, id }))
  }
}

/** Whether a run phase still has work on screen. */
function isRunActive(phase: string | undefined): boolean {
  return phase !== undefined && !['idle', 'done', 'error', 'cancelled'].includes(phase)
}

function errorText(error: unknown): string {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    const code = (error as { code?: unknown }).code
    if (typeof message === 'string') return typeof code === 'string' ? `${code}: ${message}` : message
  }
  return typeof error === 'string' ? error : JSON.stringify(error)
}
