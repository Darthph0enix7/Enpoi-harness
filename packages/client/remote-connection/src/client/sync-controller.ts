/** State and actions for the Connections → Sync section. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  ConnectionsSyncCategory,
  ConnectionsSyncConflict,
  ConnectionsSyncLog,
  ConnectionsSyncMode,
  ConnectionsSyncPair,
  ConnectionsSyncPending,
  ConnectionsSyncPin,
  ConnectionsSyncStatus,
} from '@deepseek-ai/dsh-connections-contract'

/** Generated owner-authenticated `connections.sync.*` methods. */
export interface ConnectionsSyncApi {
  'sync.status'(): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setMode'(request: { deviceId: string; category: ConnectionsSyncCategory; mode: ConnectionsSyncMode }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setKeys'(request: { deviceId: string; enabled: boolean }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.setGrants'(request: { deviceId: string; enabled: boolean }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.pin'(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<RemoteResult<readonly ConnectionsSyncPin[]>>
  'sync.unpin'(request: { category: ConnectionsSyncCategory; itemId: string }): Promise<RemoteResult<readonly ConnectionsSyncPin[]>>
  'sync.pins'(): Promise<RemoteResult<readonly ConnectionsSyncPin[]>>
  'sync.conflicts'(request?: { deviceId?: string }): Promise<RemoteResult<readonly ConnectionsSyncConflict[]>>
  'sync.resolve'(request: { deviceId: string; id: string; choice: 'mine' | 'theirs' | 'both' }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.pending'(request?: { deviceId?: string }): Promise<RemoteResult<readonly ConnectionsSyncPending[]>>
  'sync.applyDeletion'(request: { deviceId: string; id: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.keepDeletion'(request: { deviceId: string; id: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.now'(request?: { deviceId?: string }): Promise<RemoteResult<ConnectionsSyncStatus>>
  'sync.log'(): Promise<RemoteResult<readonly ConnectionsSyncLog[]>>
}

/** Section state. */
export interface ConnectionsSyncState {
  status: ConnectionsSyncStatus | null
  conflicts: readonly ConnectionsSyncConflict[]
  pending: readonly ConnectionsSyncPending[]
  pins: readonly ConnectionsSyncPin[]
  log: readonly ConnectionsSyncLog[]
  phase: 'loading' | 'ready' | 'error'
  busy: boolean
  notice: string | null
}

/** Registration-side face injected into the slot. */
export interface ConnectionsSyncFace {
  readonly hooks: { sync: SnapshotStore<ConnectionsSyncState> }
  readonly load: () => void
  readonly setMode: (pair: ConnectionsSyncPair, category: ConnectionsSyncCategory, mode: ConnectionsSyncMode) => void
  readonly setKeys: (pair: ConnectionsSyncPair, enabled: boolean) => void
  readonly setGrants: (pair: ConnectionsSyncPair, enabled: boolean) => void
  readonly syncNow: (deviceId?: string) => void
  readonly pin: (category: ConnectionsSyncCategory, itemId: string) => void
  readonly unpin: (category: ConnectionsSyncCategory, itemId: string) => void
  readonly resolve: (deviceId: string, id: string, choice: 'mine' | 'theirs' | 'both') => void
  readonly applyDeletion: (deviceId: string, id: string) => void
  readonly keepDeletion: (deviceId: string, id: string) => void
  readonly dismiss: () => void
}

/** Owns the section reads and writes; one instance per open page. */
export class ConnectionsSyncController {
  readonly store = createSnapshotStore<ConnectionsSyncState>({
    status: null, conflicts: [], pending: [], pins: [], log: [], phase: 'loading', busy: false, notice: null,
  })
  private timer: ReturnType<typeof setInterval> | undefined
  private live = true

  /** @param api - generated `connections` namespace with `sync.*` methods. */
  constructor(private readonly api: ConnectionsSyncApi) {}

  /** Read once and then every 15 s while the page is open. */
  start(): void {
    void this.load()
    this.timer = setInterval(() => { void this.load() }, 15_000)
  }

  /** Stop the timer and ignore late replies. */
  dispose(): void {
    this.live = false
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Bind stable actions for slot injection. */
  inject(): ConnectionsSyncFace {
    return {
      hooks: { sync: this.store },
      load: () => { void this.load() },
      setMode: (pair, category, mode) => { void this.setMode(pair, category, mode) },
      setKeys: (pair, enabled) => { void this.setKeys(pair, enabled) },
      setGrants: (pair, enabled) => { void this.setGrants(pair, enabled) },
      syncNow: (deviceId) => { void this.syncNow(deviceId) },
      pin: (category, itemId) => { void this.pin(category, itemId) },
      unpin: (category, itemId) => { void this.unpin(category, itemId) },
      resolve: (deviceId, id, choice) => { void this.resolve(deviceId, id, choice) },
      applyDeletion: (deviceId, id) => { void this.applyDeletion(deviceId, id) },
      keepDeletion: (deviceId, id) => { void this.keepDeletion(deviceId, id) },
      dismiss: () => { this.store.update((state) => { state.notice = null }) },
    }
  }

  /** Refresh the whole section. */
  async load(): Promise<void> {
    try {
      const [status, conflicts, pending, pins, log] = await Promise.all([
        this.api['sync.status'](), this.api['sync.conflicts'](), this.api['sync.pending'](), this.api['sync.pins'](), this.api['sync.log'](),
      ])
      if (!this.live) return
      if (status.ok) {
        this.store.update((state) => {
          state.status = status.value
          state.conflicts = conflicts.ok ? conflicts.value : []
          state.pending = pending.ok ? pending.value : []
          state.pins = pins.ok ? pins.value : []
          state.log = log.ok ? log.value : []
          state.phase = 'ready'
        })
      } else {
        this.store.update((state) => { if (state.status === null) state.phase = 'error' })
      }
    } catch {
      if (!this.live) return
      this.store.update((state) => { if (state.status === null) state.phase = 'error' })
    }
  }

  private async write(run: () => Promise<RemoteResult<ConnectionsSyncStatus>>, notice: string): Promise<void> {
    this.store.update((state) => { state.busy = true })
    try {
      const result = await run()
      if (!this.live) return
      this.store.update((state) => {
        state.busy = false
        if (result.ok) {
          state.status = result.value
          state.notice = notice
        }
      })
      await this.load()
    } catch {
      if (this.live) this.store.update((state) => { state.busy = false })
    }
  }

  async setMode(pair: ConnectionsSyncPair, category: ConnectionsSyncCategory, mode: ConnectionsSyncMode): Promise<void> {
    await this.write(() => this.api['sync.setMode']({ deviceId: pair.deviceId, category, mode }), `${category} → ${mode}`)
  }

  async setKeys(pair: ConnectionsSyncPair, enabled: boolean): Promise<void> {
    await this.write(() => this.api['sync.setKeys']({ deviceId: pair.deviceId, enabled }), enabled ? 'keys on' : 'keys off')
  }

  async setGrants(pair: ConnectionsSyncPair, enabled: boolean): Promise<void> {
    await this.write(() => this.api['sync.setGrants']({ deviceId: pair.deviceId, enabled }), enabled ? 'grants on' : 'grants off')
  }

  async syncNow(deviceId?: string): Promise<void> {
    await this.write(() => this.api['sync.now'](deviceId === undefined ? {} : { deviceId }), 'sync finished')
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
    await this.write(() => this.api['sync.resolve']({ deviceId, id, choice }), `conflict ${choice}`)
  }

  async applyDeletion(deviceId: string, id: string): Promise<void> {
    await this.write(() => this.api['sync.applyDeletion']({ deviceId, id }), 'deletion applied')
  }

  async keepDeletion(deviceId: string, id: string): Promise<void> {
    await this.write(() => this.api['sync.keepDeletion']({ deviceId, id }), 'kept and pinned')
  }
}
