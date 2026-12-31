/** Stick-side model sharing state and actions. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SharingStickStateView } from '@deepseek-ai/dsh-llm-shared/types'
import { codeOf, isAbsent } from './stick-access-controller.ts'

/** Generated stick-only sharing methods. */
export interface LlmSharedStickApi {
  state(): Promise<RemoteResult<SharingStickStateView>>
  refresh(): Promise<RemoteResult<SharingStickStateView>>
  signIn(password: string): Promise<RemoteResult<SharingStickStateView>>
  endSharingLease(): Promise<RemoteResult<SharingStickStateView>>
}

/** Stick-side sharing state. */
export interface StickSharingStickState {
  view: SharingStickStateView | null
  phase: 'loading' | 'ready' | 'failed' | 'absent'
  busy: boolean
  notice: { readonly kind: 'failed'; readonly detail?: string } | null
}

/** Injection face for the stick sharing section. */
export interface StickSharingStickFace {
  readonly hooks: { readonly stickSharingStick: SnapshotStore<StickSharingStickState> }
  loadSharing: () => void
  refreshSharing: () => void
  signInSharing: (password: string) => void
  endSharingLease: () => void
  dismissSharingNotice: () => void
}

const EMPTY: StickSharingStickState = {
  view: null,
  phase: 'loading',
  busy: false,
  notice: null,
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Owns the stick-side sharing state and mutations. */
export class StickSharingStickController {
  readonly store = createSnapshotStore<StickSharingStickState>(EMPTY)

  /** @param remote - generated stick-only sharing methods. */
  constructor(private readonly remote: LlmSharedStickApi) {}

  /** Stable actions bound to the section. */
  inject(): StickSharingStickFace {
    return {
      hooks: { stickSharingStick: this.store },
      loadSharing: () => { void this.load() },
      refreshSharing: () => { void this.refreshNow() },
      signInSharing: (password) => { void this.signInNow(password) },
      endSharingLease: () => { void this.endNow() },
      dismissSharingNotice: () => { this.store.update((state) => { state.notice = null }) },
    }
  }

  /** Read the current sharing state. */
  async load(): Promise<void> {
    try {
      const view = await this.call(() => this.remote.state())
      this.store.update((state) => { state.view = view; state.phase = 'ready' })
    } catch (error) {
      this.store.update((state) => { state.phase = isAbsent(error) && state.view === null ? 'absent' : 'failed' })
    }
  }

  private async refreshNow(): Promise<void> {
    try {
      const view = await this.call(() => this.remote.refresh())
      this.store.update((state) => { state.view = view; state.phase = 'ready' })
    } catch {
      // The next poll or reconnect catches up.
    }
  }

  private async signInNow(password: string): Promise<void> {
    this.store.update((state) => { state.busy = true; state.notice = null })
    try {
      const view = await this.call(() => this.remote.signIn(password))
      this.store.update((state) => { state.view = view; state.phase = 'ready' })
    } catch (error) {
      const code = codeOf(error)
      this.store.update((state) => {
        state.notice = { kind: 'failed', detail: code === 'llm-shared-stick/invalid-request' ? '' : messageOf(error) }
      })
    } finally {
      this.store.update((state) => { state.busy = false })
    }
  }

  private async endNow(): Promise<void> {
    this.store.update((state) => { state.busy = true; state.notice = null })
    try {
      const view = await this.call(() => this.remote.endSharingLease())
      this.store.update((state) => { state.view = view; state.phase = 'ready' })
    } catch (error) {
      this.store.update((state) => { state.notice = { kind: 'failed', detail: messageOf(error) } })
    } finally {
      this.store.update((state) => { state.busy = false })
    }
  }

  private async call<T>(run: () => Promise<RemoteResult<T>>): Promise<T> {
    const result = await run()
    if (!result.ok) throw result.error
    return result.value
  }
}
