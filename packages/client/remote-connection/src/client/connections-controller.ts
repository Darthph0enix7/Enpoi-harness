/** Live Connections status for the settings device card. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionsStatusView } from './connections-model.ts'

/** Generated owner-authenticated Connections methods. */
export interface ConnectionsApi {
  status(): Promise<RemoteResult<ConnectionsStatusView>>
  setRemote(enabled: boolean): Promise<RemoteResult<ConnectionsStatusView>>
}

/** Device-card state: the last status read and the switch gesture. */
export interface ConnectionsState {
  status: ConnectionsStatusView | null
  phase: 'loading' | 'ready' | 'error' | 'setting'
  /** The remote switch click is in flight; the Host may restart to apply it. */
  pendingRemote: boolean
}

/** Registration-side state and actions for the device card. */
export interface ConnectionsFace {
  readonly setRemote: (enabled: boolean) => void
  readonly reloadConnections: () => void
  /** Whether Phase 2 published `connections.pairs`; false renders the "coming" state. */
  readonly pairsAvailable: boolean
  readonly hooks: { connections: SnapshotStore<ConnectionsState> }
}

/** Polls the status while the page is open and owns the switch write. */
export class ConnectionsController {
  readonly store = createSnapshotStore<ConnectionsState>({ status: null, phase: 'loading', pendingRemote: false })
  private timer: ReturnType<typeof setInterval> | undefined
  private live = true

  /** @param remote - generated `connections` namespace methods. */
  constructor(private readonly remote: Pick<ConnectionsApi, 'status' | 'setRemote'>, readonly pairsAvailable = false) {}

  /** Begin periodic reads; the Host also probes Tailscale every 30 s. */
  start(): void {
    void this.load()
    this.timer = setInterval(() => { void this.load() }, 15_000)
  }

  /** Bind stable actions to the slot injection. */
  inject(): ConnectionsFace {
    return {
      setRemote: (enabled) => { void this.setRemote(enabled) },
      reloadConnections: () => { void this.load() },
      pairsAvailable: this.pairsAvailable,
      hooks: { connections: this.store },
    }
  }

  /** Hide the page's timer and stop accepting replies. */
  dispose(): void {
    this.live = false
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Read the Host status without hiding the last good value on failure. */
  async load(): Promise<void> {
    try {
      const result = await this.remote.status()
      if (!this.live) return
      if (!result.ok) {
        this.store.update((state) => { if (state.status === null) state.phase = 'error' })
        return
      }
      this.store.update((state) => {
        state.status = result.value
        state.phase = 'ready'
      })
    } catch {
      if (!this.live) return
      this.store.update((state) => { if (state.status === null) state.phase = 'error' })
    }
  }

  /** Persist the switch; the Host requests a managed restart when the listener must change. */
  async setRemote(enabled: boolean): Promise<void> {
    this.store.update((state) => { state.pendingRemote = true })
    try {
      const result = await this.remote.setRemote(enabled)
      if (!this.live) return
      if (!result.ok) {
        this.store.update((state) => { state.pendingRemote = false })
        return
      }
      this.store.update((state) => {
        state.status = result.value
        state.phase = 'ready'
        state.pendingRemote = false
      })
    } catch {
      if (!this.live) return
      this.store.update((state) => { state.pendingRemote = false })
    }
  }
}
