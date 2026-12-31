/** Owner-side model sharing state, actions, and pushed-event updates. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  OfferableModelView,
  SharedModelEventView,
  SharedModelRefView,
  SharingDefaultSelectorView,
  SharingStatusView,
} from '@deepseek-ai/dsh-llm-shared/types'
import { codeOf, isAbsent } from './stick-access-controller.ts'

/** Generated owner-only sharing methods. */
export interface LlmSharedSharingApi {
  getSharingStatus(): Promise<RemoteResult<SharingStatusView>>
  setSharingPassword(password: string): Promise<RemoteResult<SharingStatusView>>
  removeSharingPassword(): Promise<RemoteResult<SharingStatusView>>
  setSharingDefault(selector: SharingDefaultSelectorView): Promise<RemoteResult<SharingStatusView>>
  setSharedModels(models: readonly SharedModelRefView[]): Promise<RemoteResult<SharingStatusView>>
  unlockStickSharing(stickId: string): Promise<RemoteResult<SharingStatusView>>
  listOfferableModels(): Promise<RemoteResult<readonly OfferableModelView[]>>
}

/** Notice kinds the owner sharing section translates. */
export type StickSharingNoticeKind =
  | 'saved'
  | 'removed'
  | 'default-saved'
  | 'models-saved'
  | 'unlocked'
  | 'failed'
  | 'password-too-short'
  | 'invalid-selector'
  | 'invalid-models'

/** One notice shown by the owner sharing section. */
export interface StickSharingNotice {
  readonly kind: StickSharingNoticeKind
  readonly detail?: string
}

/** Owner-side sharing state. */
export interface StickSharingState {
  status: SharingStatusView | null
  phase: 'loading' | 'ready' | 'failed' | 'absent'
  busy: boolean
  notice: StickSharingNotice | null
  offerable: readonly OfferableModelView[]
  offerablePhase: 'idle' | 'loading' | 'ready' | 'failed'
}

/** Injection face for the owner sharing section. */
export interface StickSharingFace {
  readonly hooks: { readonly stickSharing: SnapshotStore<StickSharingState> }
  loadSharing: () => void
  setSharingPassword: (password: string) => void
  removeSharingPassword: () => void
  setSharingDefault: (selector: SharingDefaultSelectorView) => void
  setSharedModels: (models: readonly SharedModelRefView[]) => void
  unlockStickSharing: (stickId: string) => void
  loadOfferableModels: () => void
  dismissSharingNotice: () => void
}

const EMPTY: StickSharingState = {
  status: null,
  phase: 'loading',
  busy: false,
  notice: null,
  offerable: [],
  offerablePhase: 'idle',
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Owns the owner-side sharing status and mutations. */
export class StickSharingController {
  readonly store = createSnapshotStore<StickSharingState>(EMPTY)
  private loading: Promise<void> | undefined
  private offerableRead = 0

  /** @param remote - generated owner-only sharing methods. */
  constructor(private readonly remote: LlmSharedSharingApi) {}

  /** Stable actions bound to the section. */
  inject(): StickSharingFace {
    return {
      hooks: { stickSharing: this.store },
      loadSharing: () => { void this.load() },
      setSharingPassword: (password) => { void this.setPasswordNow(password) },
      removeSharingPassword: () => { void this.removePasswordNow() },
      setSharingDefault: (selector) => { void this.setDefaultNow(selector) },
      setSharedModels: (models) => { void this.setModelsNow(models) },
      unlockStickSharing: (stickId) => { void this.unlockNow(stickId) },
      loadOfferableModels: () => { void this.loadOfferableNow() },
      dismissSharingNotice: () => { this.store.update((state) => { state.notice = null }) },
    }
  }

  /** Fetch the sharing status; concurrent callers share one read. */
  async load(): Promise<void> {
    this.loading ??= this.loadOnce().finally(() => { this.loading = undefined })
    await this.loading
  }

  private async loadOnce(): Promise<void> {
    try {
      const status = await this.call(() => this.remote.getSharingStatus())
      this.store.update((state) => { state.status = status; state.phase = 'ready' })
    } catch (error) {
      this.store.update((state) => { state.phase = isAbsent(error) && state.status === null ? 'absent' : 'failed' })
    }
  }

  /** Apply one pushed shared-model event without polling. */
  consumeEvent(event: SharedModelEventView): void {
    if (event.type === 'sharing-changed') void this.load()
  }

  private async loadOfferableNow(): Promise<void> {
    const read = ++this.offerableRead
    this.store.update((state) => { if (state.offerablePhase !== 'ready') state.offerablePhase = 'loading' })
    try {
      const offerable = await this.call(() => this.remote.listOfferableModels())
      if (read !== this.offerableRead) return
      this.store.update((state) => { state.offerable = offerable; state.offerablePhase = 'ready' })
    } catch {
      if (read !== this.offerableRead) return
      this.store.update((state) => { state.offerablePhase = 'failed' })
    }
  }

  private async setPasswordNow(password: string): Promise<void> {
    await this.run(async () => {
      const status = await this.call(() => this.remote.setSharingPassword(password))
      this.store.update((state) => { state.status = status; state.notice = { kind: 'saved' } })
    }, 'password-too-short')
  }

  private async removePasswordNow(): Promise<void> {
    await this.run(async () => {
      const status = await this.call(() => this.remote.removeSharingPassword())
      this.store.update((state) => { state.status = status; state.notice = { kind: 'removed' } })
    })
  }

  private async setDefaultNow(selector: SharingDefaultSelectorView): Promise<void> {
    await this.run(async () => {
      const status = await this.call(() => this.remote.setSharingDefault(selector))
      this.store.update((state) => { state.status = status; state.notice = { kind: 'default-saved' } })
    }, 'invalid-selector')
  }

  private async setModelsNow(models: readonly SharedModelRefView[]): Promise<void> {
    await this.run(async () => {
      const status = await this.call(() => this.remote.setSharedModels(models))
      this.store.update((state) => { state.status = status; state.notice = { kind: 'models-saved' } })
    }, 'invalid-models')
  }

  private async unlockNow(stickId: string): Promise<void> {
    await this.run(async () => {
      const status = await this.call(() => this.remote.unlockStickSharing(stickId))
      this.store.update((state) => { state.status = status; state.notice = { kind: 'unlocked' } })
    })
  }

  private async run(action: () => Promise<void>, special?: StickSharingNoticeKind): Promise<void> {
    this.store.update((state) => { state.busy = true })
    try {
      await action()
    } catch (error) {
      const code = codeOf(error)
      const kind: StickSharingNoticeKind = code === 'llm-shared/password-too-short'
        ? 'password-too-short'
        : code === 'llm-shared/invalid-selector'
          ? 'invalid-selector'
          : code === 'llm-shared/invalid-models'
            ? 'invalid-models'
            : special ?? 'failed'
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
