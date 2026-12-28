/** Stick-side USB access state and actions. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { StickAccessStickStateView } from '@deepseek-ai/dsh-api-stick-access/types'

/** Generated stick-only methods. */
export interface StickAccessStickApi {
  card(): Promise<RemoteResult<string>>
  state(): Promise<RemoteResult<StickAccessStickStateView>>
  importInvite(invite: string): Promise<RemoteResult<StickAccessStickStateView>>
  askAgain(): Promise<RemoteResult<StickAccessStickStateView>>
  disconnect(): Promise<RemoteResult<StickAccessStickStateView>>
}

/** Notice kinds the stick section translates. */
export type StickAccessStickNoticeKind = 'invalid-invite' | 'failed' | 'imported' | 'disconnected' | 'asked'

/** Stick-side state rendered by the section. */
export interface StickAccessStickState {
  view: StickAccessStickStateView | null
  phase: 'loading' | 'ready' | 'failed'
  busy: boolean
  notice: { readonly kind: StickAccessStickNoticeKind; readonly detail?: string } | null
}

/** Injection face for the stick section. */
export interface StickAccessStickFace {
  readonly hooks: { readonly stickAccessStick: SnapshotStore<StickAccessStickState> }
  /** Named apart from the slot's shared props, which win over an entry's own. */
  loadStickState: () => void
  importInvite: (invite: string) => void
  askAgain: () => void
  disconnect: () => void
  dismissNotice: () => void
}

const EMPTY: StickAccessStickState = { view: null, phase: 'loading', busy: false, notice: null }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function codeOf(error: unknown): string | undefined {
  return error instanceof RemoteError ? String(error.code) : undefined
}

/** Owns the stick-side state and mutations. */
export class StickAccessStickController {
  readonly store = createSnapshotStore<StickAccessStickState>(EMPTY)

  /** @param remote - generated stick-only methods. */
  constructor(private readonly remote: StickAccessStickApi) {}

  /** Stable actions bound to the section. */
  inject(): StickAccessStickFace {
    return {
      hooks: { stickAccessStick: this.store },
      loadStickState: () => { void this.load() },
      importInvite: (invite) => { void this.importInviteNow(invite) },
      askAgain: () => { void this.askAgainNow() },
      disconnect: () => { void this.disconnectNow() },
      dismissNotice: () => { this.store.update((state) => { state.notice = null }) },
    }
  }

  /** Read the current stick state. */
  async load(): Promise<void> {
    try {
      const view = await this.call(() => this.remote.state())
      this.store.update((state) => { state.view = view; state.phase = 'ready' })
    } catch {
      this.store.update((state) => { state.phase = 'failed' })
    }
  }

  private async importInviteNow(invite: string): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.importInvite(invite))
      this.store.update((state) => { state.view = view; state.notice = { kind: 'imported' } })
    })
  }

  private async askAgainNow(): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.askAgain())
      this.store.update((state) => { state.view = view; state.notice = { kind: 'asked' } })
    })
  }

  private async disconnectNow(): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.disconnect())
      this.store.update((state) => { state.view = view; state.notice = { kind: 'disconnected' } })
    })
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.store.update((state) => { state.busy = true })
    try {
      await action()
    } catch (error) {
      const code = codeOf(error)
      const kind: StickAccessStickNoticeKind = code === 'stick-access/invalid-invite' ? 'invalid-invite' : 'failed'
      this.store.update((state) => {
        state.notice = kind === 'failed' ? { kind, detail: messageOf(error) } : { kind }
      })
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
