/** Stick-side USB access state and actions. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { clearBrowserOriginData } from '@deepseek-ai/dsh-client-ui-primitives'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  PendingExecApprovalView,
  StickAccessStickStateView,
  StickApprovalAnswerRequest,
  StickApprovalAnswerView,
} from '@deepseek-ai/dsh-api-stick-access/types'
import { codeOf, isAbsent } from './stick-access-controller.ts'

/** Generated stick-only methods. */
export interface StickAccessStickApi {
  card(): Promise<RemoteResult<string>>
  state(): Promise<RemoteResult<StickAccessStickStateView>>
  importInvite(invite: string): Promise<RemoteResult<StickAccessStickStateView>>
  askAgain(): Promise<RemoteResult<StickAccessStickStateView>>
  disconnect(): Promise<RemoteResult<StickAccessStickStateView>>
  setMode(mode: 'allow' | 'ask' | 'off'): Promise<RemoteResult<StickAccessStickStateView>>
  stop(): Promise<RemoteResult<StickAccessStickStateView>>
  listApprovals(): Promise<RemoteResult<readonly PendingExecApprovalView[]>>
  answerApproval(request: StickApprovalAnswerRequest): Promise<RemoteResult<StickApprovalAnswerView>>
}

/** Notice kinds the stick section translates. */
export type StickAccessStickNoticeKind = 'invalid-invite' | 'mode-failed' | 'failed'

/** Brief outcome shown by the approval overlay. */
export type StickAccessApprovalNotice =
  | { readonly kind: 'already-settled' }
  | { readonly kind: 'failed'; readonly detail?: string }

/** Work the finish cleanup stopped before saving failed. */
export type StickFinishStopped = 'agent' | 'commands' | 'terminal' | 'remote'

function isStopped(value: unknown): value is StickFinishStopped {
  return value === 'agent' || value === 'commands' || value === 'terminal' || value === 'remote'
}

/** Stick-side state rendered by the section. */
export interface StickAccessStickState {
  view: StickAccessStickStateView | null
  /** `absent`: this Host is not a stick, so nothing is shown. */
  phase: 'loading' | 'ready' | 'failed' | 'absent'
  busy: boolean
  finishing: boolean
  finished: boolean
  finishBusy: boolean
  finishPending: boolean
  finishError: string | undefined
  finishSaved: boolean | undefined
  finishStopped: readonly StickFinishStopped[]
  notice: { readonly kind: StickAccessStickNoticeKind; readonly detail?: string } | null
  /** Last state read failure, shown when the Host cannot be reached. */
  loadError?: string | undefined
  approvals: readonly PendingExecApprovalView[]
  approvalNotice: StickAccessApprovalNotice | null
  answering: string | null
}

/** Injection face for the stick section. */
export interface StickAccessStickFace {
  readonly hooks: { readonly stickAccessStick: SnapshotStore<StickAccessStickState> }
  /** Named apart from the slot's shared props, which win over an entry's own. */
  loadStickState: () => void
  importInvite: (invite: string) => Promise<boolean>
  askAgain: () => void
  disconnect: () => void
  dismissNotice: () => void
  setRemoteMode: (mode: 'allow' | 'ask' | 'off') => void
  stop: () => void
  finish: (options?: { confirmed?: boolean; force?: boolean }) => void
  cancelFinish: () => void
  answerApproval: (askId: string, outcome: 'allowed-once' | 'rejected') => void
  dismissApprovalNotice: () => void
}

const EMPTY: StickAccessStickState = {
  view: null,
  phase: 'loading',
  busy: false,
  finishing: false,
  finished: false,
  finishBusy: false,
  finishPending: false,
  finishError: undefined,
  finishSaved: undefined,
  finishStopped: [],
  notice: null,
  approvals: [],
  approvalNotice: null,
  answering: null,
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sortApprovals(approvals: readonly PendingExecApprovalView[]): readonly PendingExecApprovalView[] {
  return [...approvals].sort((left, right) => left.since - right.since || left.askId.localeCompare(right.askId))
}

/** Owns the stick-side state and mutations. */
export class StickAccessStickController {
  readonly store = createSnapshotStore<StickAccessStickState>(EMPTY)
  private approvalsLoaded = false
  /** Counts pushed lists, so a slower read never replaces a newer one. */
  private approvalPushes = 0
  private lastConnection: string | undefined

  /** @param remote - generated stick-only methods. */
  constructor(private readonly remote: StickAccessStickApi) {}

  /** Stable actions bound to the section. */
  inject(): StickAccessStickFace {
    return {
      hooks: { stickAccessStick: this.store },
      loadStickState: () => { void this.load() },
      importInvite: invite => this.importInviteNow(invite),
      askAgain: () => { void this.askAgainNow() },
      disconnect: () => { void this.disconnectNow() },
      dismissNotice: () => { this.store.update((state) => { state.notice = null }) },
      setRemoteMode: (mode) => { void this.setModeNow(mode) },
      stop: () => { void this.stopNow() },
      finish: (options) => { void this.finishNow(options) },
      cancelFinish: () => { this.store.update((state) => { state.finishBusy = false; state.finishError = undefined }) },
      answerApproval: (askId, outcome) => { void this.answerApprovalNow(askId, outcome) },
      dismissApprovalNotice: () => { this.store.update((state) => { state.approvalNotice = null }) },
    }
  }

  /** Read the current stick state; catch up approvals on start and after a reconnect. */
  async load(): Promise<void> {
    try {
      const view = await this.call(() => this.remote.state())
      this.store.update((state) => { state.view = view; state.phase = 'ready'; state.loadError = undefined })
      const connection = view.state === 'approved' ? view.connectedDevice ?? '' : undefined
      const previous = this.lastConnection
      this.lastConnection = connection
      if (!this.approvalsLoaded || connection !== previous) {
        this.approvalsLoaded = true
        await this.loadApprovals()
      }
    } catch (error) {
      this.store.update((state) => {
        state.phase = isAbsent(error) && state.view === null ? 'absent' : 'failed'
        state.loadError = messageOf(error)
      })
    }
  }

  /** Read the pending approvals once; the event stream keeps them current afterwards. */
  async loadApprovals(): Promise<void> {
    const pushes = this.approvalPushes
    try {
      const approvals = await this.call(() => this.remote.listApprovals())
      if (pushes !== this.approvalPushes) return
      this.store.update((state) => { state.approvals = sortApprovals(approvals) })
    } catch {
      // The event stream and the next reconnect catch-up will refresh the list.
    }
  }

  /** Apply one pushed approval list without polling. */
  consumeApprovals(pending: readonly PendingExecApprovalView[]): void {
    this.approvalPushes += 1
    const next = sortApprovals(pending)
    this.store.update((state) => {
      const previousIds = new Set(state.approvals.map(approval => approval.askId))
      const hasNew = next.some(approval => !previousIds.has(approval.askId))
      state.approvals = next
      if (hasNew) state.approvalNotice = null
    })
  }

  private async importInviteNow(invite: string): Promise<boolean> {
    return await this.run(async () => {
      const view = await this.call(() => this.remote.importInvite(invite))
      this.store.update((state) => { state.view = view; state.notice = null })
    })
  }

  private async askAgainNow(): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.askAgain())
      this.store.update((state) => { state.view = view; state.notice = null })
    })
  }

  private async disconnectNow(): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.disconnect())
      this.store.update((state) => { state.view = view; state.notice = null })
    })
  }

  private async setModeNow(mode: 'allow' | 'ask' | 'off'): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.setMode(mode))
      this.store.update((state) => { state.view = view; state.notice = null })
    }, 'mode-failed')
  }

  private async stopNow(): Promise<void> {
    await this.run(async () => {
      const view = await this.call(() => this.remote.stop())
      this.store.update((state) => { state.view = view; state.notice = null })
    })
  }

  private async finishNow(options: { confirmed?: boolean; force?: boolean } = {}): Promise<void> {
    this.store.update((state) => {
      state.finishing = true
      state.finishBusy = false
      state.finishPending = false
      state.finishError = undefined
      state.finishStopped = []
      state.notice = null
    })
    try {
      const response = await fetch('/__enpoi-stick-finish', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmed: options.confirmed === true || options.force === true, force: options.force === true }),
      })
      const body = await response.json().catch(() => ({})) as {
        ok?: boolean
        busy?: boolean
        error?: string
        detail?: string
        saved?: boolean
        stopped?: unknown
      }
      if (response.status === 409 && body.busy === true) {
        this.store.update((state) => { state.finishing = false; state.finishBusy = true })
        return
      }
      if (!response.ok || body.ok !== true) {
        const stopped = Array.isArray(body.stopped) ? body.stopped.filter(isStopped) : []
        this.store.update((state) => { state.finishStopped = stopped })
        throw new Error(body.detail ?? body.error ?? `HTTP ${String(response.status)}`)
      }
      // The stick's page script shows the final notice and needs this answer.
      ;(globalThis as { __enpoiStickFinish?: { saved: boolean } }).__enpoiStickFinish = { saved: body.saved !== false }
      // The finish request was accepted. Only now clear browser data, because
      // the request itself needed the login cookie.
      await clearBrowserOriginData()
      // The stick stays in use until the server process has ended. Wait for
      // the status route to disappear before saying it can be removed.
      const gone = await this.waitForServerGone()
      if (gone === 'timeout') {
        this.store.update((state) => {
          state.finishing = false
          state.finishPending = true
        })
        return
      }
      this.store.update((state) => {
        state.finishing = false
        state.finished = true
        state.finishSaved = body.saved !== false
      })
    } catch (error) {
      this.store.update((state) => {
        state.finishing = false
        state.finishError = messageOf(error)
      })
    }
  }

  private async waitForServerGone(): Promise<'gone' | 'timeout'> {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch('/__enpoi-stick-status', { cache: 'no-store' })
        // Any HTTP answer proves the server is still alive, including a 401
        // after the login cookie was cleared. Only a failed connection counts
        // as gone.
        try { await response.body?.cancel() } catch { /* body already closed */ }
      } catch {
        return 'gone'
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, 250) })
    }
    return 'timeout'
  }

  private async answerApprovalNow(askId: string, outcome: 'allowed-once' | 'rejected'): Promise<void> {
    this.store.update((state) => { state.answering = askId })
    try {
      const result = await this.call(() => this.remote.answerApproval({ askId, outcome }))
      this.store.update((state) => {
        state.approvals = state.approvals.filter(approval => approval.askId !== askId)
        state.approvalNotice = result.accepted ? null : { kind: 'already-settled' }
      })
    } catch (error) {
      this.store.update((state) => {
        state.approvalNotice = { kind: 'failed', detail: messageOf(error) }
      })
    } finally {
      this.store.update((state) => { state.answering = null })
    }
  }

  private async run(action: () => Promise<void>, failureKind: StickAccessStickNoticeKind = 'failed'): Promise<boolean> {
    this.store.update((state) => { state.busy = true })
    try {
      await action()
      return true
    } catch (error) {
      const code = codeOf(error)
      const kind: StickAccessStickNoticeKind = code === 'stick-access/invalid-invite' ? 'invalid-invite' : failureKind
      this.store.update((state) => {
        state.notice = kind === 'failed' || kind === 'mode-failed' ? { kind, detail: messageOf(error) } : { kind }
      })
      return false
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
