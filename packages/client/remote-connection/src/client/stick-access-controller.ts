/** Owner-side USB stick access state, actions, and pushed-event updates. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  GrantView,
  PendingRequestView,
  RegisterStickResultView,
  StickAccessEventView,
  StickAccessStatusView,
  StickView,
} from '@deepseek-ai/dsh-api-stick-access/types'
import type {
  ModelPermissionView,
  OfferableModelView,
  SetModelPermissionRequest,
  SharedModelEventView,
} from '@deepseek-ai/dsh-llm-shared/types'

/** Generated owner-only stick access methods. */
export interface StickAccessApi {
  status(): Promise<RemoteResult<StickAccessStatusView>>
  getRelayUrl(): Promise<RemoteResult<string>>
  setRelayUrl(url: string): Promise<RemoteResult<StickAccessStatusView>>
  listSticks(): Promise<RemoteResult<readonly StickView[]>>
  listPending(): Promise<RemoteResult<readonly PendingRequestView[]>>
  listGrants(): Promise<RemoteResult<readonly GrantView[]>>
  registerStick(request: { readonly card: string; readonly mode: 'add' | 'ticket' }): Promise<RemoteResult<RegisterStickResultView>>
  approve(request: { readonly stickId: string; readonly linkId: string; readonly expiresAt?: number }): Promise<RemoteResult<GrantView>>
  refuse(request: { readonly stickId: string; readonly linkId: string }): Promise<RemoteResult<void>>
  revoke(grantId: string): Promise<RemoteResult<boolean>>
  block(stickId: string): Promise<RemoteResult<void>>
}

/** Generated owner-only shared model methods. */
export interface LlmSharedApi {
  listPermissions(): Promise<RemoteResult<readonly ModelPermissionView[]>>
  listOfferableModels(): Promise<RemoteResult<readonly OfferableModelView[]>>
  setPermission(request: SetModelPermissionRequest): Promise<RemoteResult<ModelPermissionView>>
  removePermission(id: string): Promise<RemoteResult<boolean>>
}

/** Notice kinds the section and toast translate. */
export type StickAccessNoticeKind =
  | 'stale'
  | 'failed'
  | 'saved'
  | 'invalid-relay'
  | 'invalid-invite'
  | 'blocked'
  | 'revoked'
  | 'approved'
  | 'refused'
  | 'permission-saved'
  | 'permission-removed'
  | 'permission-damaged'
  | 'permission-failed'
  | 'model-not-offerable'
  | 'grant-gone'
  | 'invalid-limit'

/** One notice shown by the section or toast. */
export interface StickAccessNotice {
  readonly kind: StickAccessNoticeKind
  readonly detail?: string
}

/** Owner-side state rendered by the section and toast. */
export interface StickAccessState {
  status: StickAccessStatusView | null
  sticks: readonly StickView[]
  pending: readonly PendingRequestView[]
  grants: readonly GrantView[]
  /** `absent`: this Host does not run the owner service, so nothing is shown. */
  phase: 'loading' | 'ready' | 'failed' | 'absent'
  notice: StickAccessNotice | null
  busy: boolean
  pageVisible: boolean
  invite: RegisterStickResultView | null
  permissions: readonly ModelPermissionView[]
  /** `absent`: this Host does not run the shared model service. */
  permissionsPhase: 'loading' | 'ready' | 'failed' | 'damaged' | 'absent'
  offerable: readonly OfferableModelView[]
  offerablePhase: 'idle' | 'loading' | 'ready' | 'failed'
  modelsBusy: boolean
}

/** Injection face shared by the section and toast. */
export interface StickAccessFace {
  readonly hooks: { readonly stickAccess: SnapshotStore<StickAccessState> }
  /** Named apart from the slot's shared props, which win over an entry's own. */
  loadSticks: () => void
  registerStick: (card: string, mode: 'add' | 'ticket') => void
  approve: (stickId: string, linkId: string) => void
  refuse: (stickId: string, linkId: string) => void
  revoke: (grantId: string) => void
  block: (stickId: string) => void
  setRelayUrl: (url: string) => void
  dismissNotice: () => void
  clearInvite: () => void
  setSticksVisible: (visible: boolean) => void
  loadModelPermissions: () => void
  loadOfferableModels: () => void
  setModelPermission: (request: SetModelPermissionRequest) => void
  removeModelPermission: (id: string) => void
}

const EMPTY: StickAccessState = {
  status: null,
  sticks: [],
  pending: [],
  grants: [],
  phase: 'loading',
  notice: null,
  busy: false,
  pageVisible: false,
  invite: null,
  permissions: [],
  permissionsPhase: 'loading',
  offerable: [],
  offerablePhase: 'idle',
  modelsBusy: false,
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a Remote failure's code. Never by instanceof: the failure comes from
 * another bundle's copy of the class.
 * @param error - a caught value.
 * @returns the code, or undefined for other errors.
 */
export function codeOf(error: unknown): string | undefined {
  const code = (error as { readonly code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * The browser code is the same on every Host, so each side also asks for the
 * service only the other side runs.
 * @param error - a caught value.
 * @returns whether this Host does not run the service.
 */
export function isAbsent(error: unknown): boolean {
  const code = codeOf(error)
  return code === 'gateway/service-unavailable' || code === 'gateway/invocation-unavailable'
}

/** Owns the owner-side lists and mutations; events refresh it without polling. */
export class StickAccessController {
  readonly store = createSnapshotStore<StickAccessState>(EMPTY)
  private loading: Promise<void> | undefined
  private permissionsRead = 0
  private offerableRead = 0

  /**
   * @param remote - generated owner-only stick access methods.
   * @param models - lazy resolver for the optional shared model namespace.
   */
  constructor(
    private readonly remote: StickAccessApi,
    private readonly models?: () => LlmSharedApi | undefined,
  ) {}

  /** Stable actions bound to the section and toast. */
  inject(): StickAccessFace {
    return {
      hooks: { stickAccess: this.store },
      loadSticks: () => { void this.load() },
      registerStick: (card, mode) => { void this.registerStickNow(card, mode) },
      approve: (stickId, linkId) => { void this.approveNow(stickId, linkId) },
      refuse: (stickId, linkId) => { void this.refuseNow(stickId, linkId) },
      revoke: (grantId) => { void this.revokeNow(grantId) },
      block: (stickId) => { void this.blockNow(stickId) },
      setRelayUrl: (url) => { void this.setRelayUrlNow(url) },
      dismissNotice: () => { this.store.update((state) => { state.notice = null }) },
      clearInvite: () => { this.store.update((state) => { state.invite = null }) },
      setSticksVisible: (visible) => { this.store.update((state) => { state.pageVisible = visible }) },
      loadModelPermissions: () => { void this.loadPermissions() },
      loadOfferableModels: () => { void this.loadOfferableModelsNow() },
      setModelPermission: (request) => { void this.setModelPermissionNow(request) },
      removeModelPermission: (id) => { void this.removeModelPermissionNow(id) },
    }
  }

  /** Fetch status and all three lists; concurrent callers share one read. */
  async load(): Promise<void> {
    this.loading ??= this.loadOnce().finally(() => { this.loading = undefined })
    await this.loading
  }

  private async loadOnce(): Promise<void> {
    try {
      const [status, sticks, pending, grants] = await Promise.all([
        this.call(() => this.remote.status()),
        this.call(() => this.remote.listSticks()),
        this.call(() => this.remote.listPending()),
        this.call(() => this.remote.listGrants()),
      ])
      this.store.update((state) => {
        state.status = status
        state.sticks = sticks
        state.pending = pending
        state.grants = grants
        state.phase = 'ready'
      })
    } catch (error) {
      this.store.update((state) => { state.phase = isAbsent(error) && state.status === null ? 'absent' : 'failed' })
      return
    }
    await this.loadPermissions()
  }

  /** Read the stored model permissions; a damaged file is reported without hiding the rest. */
  async loadPermissions(): Promise<void> {
    const models = this.models?.()
    if (models === undefined) {
      this.store.update((state) => { state.permissions = []; state.permissionsPhase = 'absent' })
      return
    }
    // Answers can arrive out of order; only the newest read may replace the list.
    const read = ++this.permissionsRead
    try {
      const permissions = await this.call(() => models.listPermissions())
      if (read !== this.permissionsRead) return
      this.store.update((state) => { state.permissions = permissions; state.permissionsPhase = 'ready' })
    } catch (error) {
      if (read !== this.permissionsRead) return
      const code = codeOf(error)
      this.store.update((state) => {
        state.permissions = []
        state.permissionsPhase = code === 'llm-shared/permissions-damaged'
          ? 'damaged'
          : isAbsent(error) ? 'absent' : 'failed'
      })
    }
  }

  /** Apply one pushed shared-model event without polling. */
  consumeModelEvent(_event: SharedModelEventView): void {
    void this.loadPermissions()
  }

  /** Apply one pushed event immediately, then refresh the lists. */
  consumeEvent(event: StickAccessEventView): void {
    this.store.update((state) => {
      switch (event.type) {
        case 'request':
          state.pending = [...state.pending.filter(row => row.stickId !== event.request.stickId), event.request]
          // The outcome of an earlier request would read as this one's.
          if (state.notice?.kind === 'refused' || state.notice?.kind === 'revoked') state.notice = null
          break
        case 'request-ended':
        case 'refused':
          state.pending = state.pending.filter(row => row.stickId !== event.stickId)
          break
        case 'approved':
          state.pending = state.pending.filter(row => row.stickId !== event.grant.stickId)
          if (!state.grants.some(grant => grant.grantId === event.grant.grantId)) {
            state.grants = [...state.grants, event.grant]
          }
          break
        case 'revoked':
        case 'grant-expired':
          state.grants = state.grants.filter(grant => grant.grantId !== event.grant.grantId)
          break
        case 'stick-registered':
          if (!state.sticks.some(stick => stick.deviceId === event.stick.deviceId)) {
            state.sticks = [...state.sticks, event.stick]
          }
          break
        case 'stick-blocked':
          state.sticks = state.sticks.filter(stick => stick.deviceId !== event.stickId)
          state.pending = state.pending.filter(row => row.stickId !== event.stickId)
          state.grants = state.grants.filter(grant => grant.stickId !== event.stickId)
          break
        case 'target-state':
          state.grants = state.grants.map(grant => grant.stickId === event.stickId
            ? { ...grant, online: event.online, targetName: event.targetName }
            : grant)
          break
        case 'relay-state':
          if (state.status !== null) state.status = { ...state.status, relayActive: event.running }
          break
      }
    })
    void this.load()
  }

  private async registerStickNow(card: string, mode: 'add' | 'ticket'): Promise<void> {
    await this.run(async () => {
      const result = await this.call(() => this.remote.registerStick({ card, mode }))
      this.store.update((state) => { state.invite = result; state.notice = null })
      await this.load()
    })
  }

  private async approveNow(stickId: string, linkId: string): Promise<void> {
    await this.run(async () => {
      await this.call(() => this.remote.approve({ stickId, linkId }))
      this.store.update((state) => { state.notice = { kind: 'approved' } })
      await this.load()
    })
  }

  private async refuseNow(stickId: string, linkId: string): Promise<void> {
    await this.run(async () => {
      await this.call(() => this.remote.refuse({ stickId, linkId }))
      this.store.update((state) => { state.notice = { kind: 'refused' } })
      await this.load()
    })
  }

  private async revokeNow(grantId: string): Promise<void> {
    await this.run(async () => {
      await this.call(() => this.remote.revoke(grantId))
      this.store.update((state) => { state.notice = { kind: 'revoked' } })
      await this.load()
    })
  }

  private async blockNow(stickId: string): Promise<void> {
    await this.run(async () => {
      await this.call(() => this.remote.block(stickId))
      this.store.update((state) => { state.notice = { kind: 'blocked' } })
      await this.load()
    })
  }

  private async setRelayUrlNow(url: string): Promise<void> {
    await this.run(async () => {
      const status = await this.call(() => this.remote.setRelayUrl(url))
      this.store.update((state) => { state.status = status; state.notice = { kind: 'saved' } })
    })
  }

  private async loadOfferableModelsNow(): Promise<void> {
    const models = this.models?.()
    if (models === undefined) return
    // Every opening reads again; an earlier list stays visible meanwhile.
    const read = ++this.offerableRead
    this.store.update((state) => { if (state.offerablePhase !== 'ready') state.offerablePhase = 'loading' })
    try {
      const offerable = await this.call(() => models.listOfferableModels())
      if (read !== this.offerableRead) return
      this.store.update((state) => { state.offerable = offerable; state.offerablePhase = 'ready' })
    } catch {
      if (read !== this.offerableRead) return
      this.store.update((state) => { state.offerablePhase = 'failed' })
    }
  }

  private async setModelPermissionNow(request: SetModelPermissionRequest): Promise<void> {
    const models = this.models?.()
    if (models === undefined) return
    this.store.update((state) => { state.modelsBusy = true })
    try {
      const permission = await this.call(() => models.setPermission(request))
      this.store.update((state) => {
        state.permissions = [
          ...state.permissions.filter(entry => entry.id !== permission.id
            && !(entry.grantId === permission.grantId && entry.model === permission.model)),
          permission,
        ]
        state.permissionsPhase = 'ready'
        state.notice = { kind: 'permission-saved' }
      })
    } catch (error) {
      const code = codeOf(error)
      this.store.update((state) => {
        if (code === 'llm-shared/permissions-damaged') {
          state.permissionsPhase = 'damaged'
          state.notice = { kind: 'permission-damaged' }
        } else if (code === 'llm-shared/grant-not-found') {
          state.notice = { kind: 'grant-gone' }
        } else if (code === 'llm-shared/model-not-offerable') {
          state.notice = { kind: 'model-not-offerable' }
        } else if (code === 'llm-shared/invalid-limit') {
          state.notice = { kind: 'invalid-limit' }
        } else {
          state.notice = { kind: 'permission-failed', detail: messageOf(error) }
        }
      })
      if (code === 'llm-shared/grant-not-found') await this.load()
    } finally {
      this.store.update((state) => { state.modelsBusy = false })
    }
  }

  private async removeModelPermissionNow(id: string): Promise<void> {
    const models = this.models?.()
    if (models === undefined) return
    this.store.update((state) => { state.modelsBusy = true })
    try {
      await this.call(() => models.removePermission(id))
      this.store.update((state) => {
        state.permissions = state.permissions.filter(entry => entry.id !== id)
        state.notice = { kind: 'permission-removed' }
      })
    } catch (error) {
      const code = codeOf(error)
      this.store.update((state) => {
        if (code === 'llm-shared/permissions-damaged') {
          state.permissionsPhase = 'damaged'
          state.notice = { kind: 'permission-damaged' }
        } else {
          state.notice = { kind: 'permission-failed', detail: messageOf(error) }
        }
      })
    } finally {
      this.store.update((state) => { state.modelsBusy = false })
    }
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.store.update((state) => { state.busy = true })
    try {
      await action()
    } catch (error) {
      const code = codeOf(error)
      const kind: StickAccessNoticeKind = code === 'stick-access/stale-request'
        ? 'stale'
        : code === 'stick-access/invalid-relay-url'
          ? 'invalid-relay'
          : code === 'stick-access/invalid-invite'
            ? 'invalid-invite'
            : 'failed'
      this.store.update((state) => {
        state.notice = kind === 'failed' ? { kind, detail: messageOf(error) } : { kind }
      })
      if (kind === 'stale') await this.load()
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
