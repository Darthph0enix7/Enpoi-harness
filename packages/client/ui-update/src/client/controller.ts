/**
 * The in-app update controller: the pollable state behind the chrome
 * indicator, the dialog actions, the two-phase run, and the post-restart
 * reload. One instance per plugin apply.
 *
 * Flow: `start` runs the engine's prepare (`starting` → `preparing` →
 * `prepared`); the prepared record is a resting state the dialog turns into
 * [Restart to update]. `apply` runs the staged apply (`applying` →
 * `success | failed | rolledback`), whose switch restarts the service: the
 * reconnected page compares the install version, writes the one-time toast
 * payload, and reloads. Retry after a failed/rolled-back apply replays
 * `apply` while the staged marker survives, and re-prepares otherwise.
 *
 * Polling policy (cheap by design):
 * - `updateCheck.status` on mount, every {@link STATUS_POLL_MS} while the tab
 *   is visible, and on window focus / visibility restore (coalesced by
 *   {@link TRIGGER_MIN_GAP_MS} and single-flight);
 * - `updateCheck.run` once on mount (to discover a prepared record that
 *   outlived the tab), and every {@link RUN_POLL_MS} only while the engine
 *   process is executing (`starting`/`preparing`/`applying`). A prepared
 *   record does not change without a user action, so it is not polled.
 */
import {
  clearSelfReloadTarget, createSnapshotStore, markSelfReloadTarget, publishClientReleaseIdentity, type SnapshotStore,
} from '@deepseek-ai/dsh-client-store'
import {
  APPLY_SWITCH_STEP, isExecutingPhase, updateCheckRpc, type UpdateCancelOutcomeWire, type UpdateCheckStatusWire, type UpdateRunWire,
} from './rpc.ts'
import { clampProgress, progressFromPoll, type UpdateProgressWire } from './progress.ts'
import type { UpdateProgressFrameWire } from './rpc.ts'
import type { UpdateProgressStream, UpdateProgressStreamHandlers } from './stream-client.ts'

/** Status poll interval while the tab is visible. */
export const STATUS_POLL_MS = 60_000

/** Polling fallback run interval (1 s) used only when the push stream is unavailable. */
export const RUN_POLL_MS = 1_000

/** Streaming poll interval (kept exported for compatibility; stream frames are pushed). */
export const STREAM_FALLBACK_POLL_MS = 1_000

/** Minimum gap between trigger-driven status polls (focus / visibility). */
export const TRIGGER_MIN_GAP_MS = 1_000

/** How long the post-success identity watch keeps re-reading the status. */
export const RELOAD_WATCH_MS = 120_000

/** Identity poll cadence while the reload watch runs. */
export const RELOAD_WATCH_TICK_MS = 2_000

/**
 * How long the switch/restart window may stay silent before the dialog stops
 * claiming progress and says the harness did not come back. The service
 * restart usually takes seconds; a dead Host never answers again.
 */
export const SWITCH_TIMEOUT_MS = 90_000

/** Restart-window notice: waiting for the reconnect, or the bounded timeout. */
export type UpdateNotice = 'restarting' | 'lost' | null

/** Session key holding `{ from, target }` while a run is in flight. */
export const PENDING_KEY = 'dsh.update.pending.v1'

/** Session key holding `{ version }` until the post-reload toast is shown. */
export const TOAST_KEY = 'dsh.update.toast.v1'

/** The published UI state. */
export interface UpdateUiState {
  /** Latest check status, or null before the first read. */
  readonly status: UpdateCheckStatusWire | null
  /** Latest run record, or null when no run was ever started. */
  readonly run: UpdateRunWire | null
  /** Whether the dialog is open. */
  readonly dialogOpen: boolean
  /** Whether a start/apply/dismiss call is in flight. */
  readonly busy: boolean
  /** Displayable failure of the last action, cleared by the next action. */
  readonly actionError: string | null
  /** Whether a manual `checkNow` call is in flight. */
  readonly checking: boolean
  /** Quiet failure of the last manual check, cleared when the next one starts. */
  readonly checkError: string | null
  /** Version to announce once after an update landed, or null. */
  readonly toastVersion: string | null
  /**
   * Restart-window notice. `restarting` once the apply reaches the switch
   * step (the UI then stops looking frozen behind a dead connection);
   * `lost` when the Host has not answered within {@link SWITCH_TIMEOUT_MS}.
   */
  readonly notice: UpdateNotice
  /** Monotonic progress snapshot (stream frame or polling fallback), or null. */
  readonly progress: UpdateProgressWire | null
  /** Whether the push progress stream is currently delivering frames. */
  readonly streaming: boolean
}

/** Session-storage face (tests inject a map-backed stub). */
export interface UpdateStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Timer seam (tests drive it manually). */
export interface UpdateTimers {
  setInterval: (handler: () => void, delayMs: number) => ReturnType<typeof setInterval>
  clearInterval: (handle: ReturnType<typeof setInterval>) => void
  setTimeout: (handler: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void
}

/** Document/window seam for visibility and focus triggers. */
export interface UpdateDom {
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
  /** Present on the document only; the window seam leaves it undefined. */
  readonly visibilityState?: DocumentVisibilityState
}

/** Controller construction inputs. */
export interface UpdateControllerOptions {
  /** Remote caller; defaults to {@link updateCheckRpc}. */
  readonly rpc?: typeof updateCheckRpc
  /** Session storage; defaults to `window.sessionStorage`. */
  readonly storage?: UpdateStorage | undefined
  /** Timer seam; defaults to the globals. */
  readonly timers?: UpdateTimers
  /** Document seam; defaults to the page document when present. */
  readonly doc?: UpdateDom | undefined
  /** Window seam; defaults to the page window when present. */
  readonly win?: UpdateDom | undefined
  /** Legacy reload seam (kept for callers; the built-in release prompt owns reload now). */
  readonly reload?: () => void
  /** Push progress stream opener; absent in tests/pages without a socket (polling fallback). */
  readonly openStream?: (handlers: UpdateProgressStreamHandlers) => UpdateProgressStream
  /** Clock seam. */
  readonly now?: () => number
  /** Status poll interval override (tests). */
  readonly statusIntervalMs?: number
  /** Run poll interval override (tests). */
  readonly runIntervalMs?: number
}

const INITIAL: UpdateUiState = {
  status: null,
  run: null,
  dialogOpen: false,
  busy: false,
  actionError: null,
  checking: false,
  checkError: null,
  toastVersion: null,
  notice: null,
  progress: null,
  streaming: false,
}

function defaultStorage(): UpdateStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    // Privacy modes can make sessionStorage access throw; the feature then
    // works without cross-reload memory.
    return undefined
  }
}

function defaultDom(kind: 'doc' | 'win'): UpdateDom | undefined {
  try {
    const value: unknown = kind === 'doc' ? globalThis.document : globalThis.window
    return value === undefined ? undefined : (value as UpdateDom)
  } catch {
    return undefined
  }
}

/** One pending marker: the install version when the run started, plus its target. */
interface PendingMarker {
  readonly from: string
  readonly target: string
}

/** Parse one storage JSON value into a plain record, or undefined. */
function readMarker(storage: UpdateStorage | undefined, key: string): Record<string, unknown> | undefined {
  if (storage === undefined) return undefined
  try {
    const raw = storage.getItem(key)
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/**
 * Owns polling, the dialog actions, and the restart detection.
 */
export class UpdateController {
  /** Published UI state, read by the indicator through the inject hook. */
  readonly store: SnapshotStore<UpdateUiState>

  private readonly options: UpdateControllerOptions
  private readonly rpc: typeof updateCheckRpc
  private readonly storage: UpdateStorage | undefined
  private readonly timers: UpdateTimers
  private readonly doc: UpdateDom | undefined
  private readonly win: UpdateDom | undefined
  private readonly now: () => number
  private readonly statusIntervalMs: number
  private readonly runIntervalMs: number
  private statusHandle: ReturnType<typeof setInterval> | null = null
  private runHandle: ReturnType<typeof setInterval> | null = null
  private statusInFlight: Promise<void> | null = null
  private runInFlight: Promise<void> | null = null
  private reloadHandle: ReturnType<typeof setInterval> | null = null
  private reloadDeadline = 0
  private stream: UpdateProgressStream | undefined
  private lastTriggerAt = Number.NEGATIVE_INFINITY
  private disposed = false
  private runLoaded = false
  private pending: PendingMarker | undefined
  /** When the run first reported the switch step, or null outside it. */
  private switchStartedAt: number | null = null

  /**
   * @param options - rpc, storage, timer, and DOM seams.
   */
  constructor(options: UpdateControllerOptions = {}) {
    this.options = options
    this.rpc = options.rpc ?? updateCheckRpc
    this.storage = 'storage' in options ? options.storage : defaultStorage()
    this.timers = options.timers ?? {
      setInterval: (handler, delayMs) => setInterval(handler, delayMs),
      clearInterval: (handle) => { clearInterval(handle) },
      setTimeout: (handler, delayMs) => setTimeout(handler, delayMs),
      clearTimeout: (handle) => { clearTimeout(handle) },
    }
    this.doc = 'doc' in options ? options.doc : defaultDom('doc')
    this.win = 'win' in options ? options.win : defaultDom('win')
    this.now = options.now ?? (() => Date.now())
    this.statusIntervalMs = options.statusIntervalMs ?? STATUS_POLL_MS
    this.runIntervalMs = options.runIntervalMs ?? RUN_POLL_MS
    this.store = createSnapshotStore<UpdateUiState>({ ...INITIAL })
    const pending = readMarker(this.storage, PENDING_KEY)
    if (pending !== undefined && typeof pending.from === 'string' && typeof pending.target === 'string') {
      this.pending = { from: pending.from, target: pending.target }
    }
    const toast = readMarker(this.storage, TOAST_KEY)
    if (toast !== undefined && typeof toast.version === 'string' && toast.version !== '') {
      this.update({ toastVersion: toast.version })
    }
    // Shown exactly once: the marker is consumed at construction.
    this.writeMarker(TOAST_KEY, undefined)
  }

  /** Attach triggers, read the status, and discover a run that outlived the tab. */
  mount(): void {
    if (this.disposed) return
    this.doc?.addEventListener('visibilitychange', this.onVisibility)
    this.win?.addEventListener('focus', this.onFocus)
    this.statusHandle = this.timers.setInterval(() => { this.onStatusTick() }, this.statusIntervalMs)
    if (this.options.openStream !== undefined) {
      this.stream = this.options.openStream({
        onFrame: (frame) => { this.applyStreamFrame(frame) },
        onUnavailable: () => { this.setStreaming(false) },
        onAvailable: () => { this.setStreaming(true) },
      })
    }
    void this.refreshStatus(true, true)
    void this.refreshRun()
  }

  /** Detach triggers and stop both polls. */
  dispose(): void {
    this.disposed = true
    if (this.statusHandle !== null) this.timers.clearInterval(this.statusHandle)
    if (this.runHandle !== null) this.timers.clearInterval(this.runHandle)
    this.stopReloadWatch()
    this.stream?.close()
    this.stream = undefined
    this.statusHandle = null
    this.runHandle = null
    this.doc?.removeEventListener('visibilitychange', this.onVisibility)
    this.win?.removeEventListener('focus', this.onFocus)
  }

  /** Open the dialog and make sure a run's state has been read once. */
  open(): void {
    this.update({ dialogOpen: true, actionError: null, checkError: null })
    void this.refreshStatus(true, true)
    void this.refreshRun()
  }

  /** Close the dialog; an executing run keeps going in the background. */
  close(): void {
    this.update({ dialogOpen: false, actionError: null })
    this.stopRunPollIfIdle()
  }

  /**
   * `[Check for updates]`: one manual `updateCheck/checkNow` (the host's
   * single-flight read). The refreshed status replaces the shared store; a
   * failure lands as the quiet inline check error, never a popup.
   */
  checkNow(): void {
    if (this.store.getSnapshot().checking) return
    this.update({ checking: true, checkError: null })
    void this.rpc('updateCheck.checkNow', {}).then((result) => {
      if (this.disposed) return
      if (!result.ok) {
        this.update({ checking: false, checkError: result.message })
        return
      }
      this.update({ checking: false, status: result.value as UpdateCheckStatusWire })
      publishClientReleaseIdentity((result.value as UpdateCheckStatusWire).current)
      this.maybeCompleteUpdate()
    })
  }

  /**
   * `[Clear update state & retry]`: asks the host to clear stale run state
   * (`updateCheck/clearStale`, which refuses while anything is genuinely
   * live), then retries — an `apply` when the record still names a valid
   * staged tree (no re-download), otherwise a fresh `start`.
   */
  recover(): void {
    if (this.store.getSnapshot().busy) return
    this.update({ busy: true, actionError: null })
    void this.rpc('updateCheck.clearStale', {}).then((result) => {
      if (this.disposed) return
      if (!result.ok) {
        this.update({ busy: false, actionError: result.message })
        return
      }
      const record = result.value === null || result.value === undefined ? null : result.value as UpdateRunWire
      const current = this.store.getSnapshot()
      this.update({
        busy: false,
        run: record,
        progress: progressFromPoll(current.status, record, current.progress),
      })
      this.syncRunPoll(record)
      if (record !== null && record.staged) this.apply()
      else this.start()
    })
  }

  /**
   * `[Update now]`: re-check the newest release first, then prepare the update
   * (`updateCheck/checkNow` → `updateCheck/start`). The host re-checks too;
   * doing it here keeps the displayed status in step with the target pinned.
   */
  start(): void {
    if (this.store.getSnapshot().busy) return
    this.update({ busy: true, actionError: null, checking: true })
    void this.rpc('updateCheck.checkNow', {}).then((checked) => {
      if (this.disposed) return
      let status = this.store.getSnapshot().status
      const refreshed = checked.ok ? checked.value as UpdateCheckStatusWire | null | undefined : undefined
      if (refreshed !== undefined && refreshed !== null && typeof refreshed === 'object'
        && typeof refreshed.current === 'object' && refreshed.current !== null) {
        status = refreshed
        this.update({ status, checking: false })
        publishClientReleaseIdentity(status.current)
      } else {
        this.update({ checking: false })
      }
      return this.rpc('updateCheck.start', {}).then((result) => {
        if (this.disposed) return
        if (!result.ok) {
          this.update({ busy: false, actionError: result.message })
          return
        }
        const run = result.value as UpdateRunWire
        this.runLoaded = true
        this.pinPending(status, run)
        this.update({
          busy: false,
          run,
          dialogOpen: true,
          progress: progressFromPoll(status, run, this.store.getSnapshot().progress),
        })
        this.maybeCompleteUpdate()
        this.syncRunPoll(run)
      })
    })
  }

  /**
   * `[Restart to update]`: apply the staged update (`updateCheck/apply`).
   *
   * Pressing the button is this tab's explicit restart decision, so the tab
   * marks itself as the initiator of the target release (sessionStorage,
   * keyed to the target version + commit): once the restarted Host answers
   * with that release the built-in release surface reloads this tab once
   * through `reloadForNewRelease`, with no prompt. Other tabs/devices have no
   * marker and keep the ordinary release prompt.
   */
  apply(): void {
    if (this.store.getSnapshot().busy) return
    const state = this.store.getSnapshot()
    const status = state.status
    const target = state.run !== null && state.run.target !== '' ? state.run.target : status?.latest?.version ?? ''
    const commit = status?.latest?.commit ?? ''
    if (target !== '' || commit !== '') {
      markSelfReloadTarget(
        { version: target, ...(commit === '' ? {} : { commit }) },
        this.storage === undefined ? undefined : this.storage,
      )
    }
    this.update({ busy: true, actionError: null })
    void this.rpc('updateCheck.apply', {}).then((result) => {
      if (this.disposed) return
      if (!result.ok) {
        // Nothing restarts: drop the tab's reload marker so a later unrelated
        // release change still shows the prompt.
        clearSelfReloadTarget(this.storage === undefined ? undefined : this.storage)
        // A refusal usually means the held record no longer matches the disk
        // (a rolled-back apply archived its staged tree): re-read so the row
        // flips from Retry to Update now instead of replaying the dead apply.
        this.update({ busy: false, actionError: result.message })
        void this.refreshRun()
        return
      }
      const applied = result.value as UpdateRunWire
      this.runLoaded = true
      this.pinPending(status, applied)
      this.update({
        busy: false,
        run: applied,
        dialogOpen: true,
        progress: progressFromPoll(status, applied, this.store.getSnapshot().progress),
      })
      this.noteRunOutcome(applied)
      this.syncRunPoll(applied)
    })
  }

  /** A failed/rolled-back/cancelled run lands no new release: drop the self-reload marker. */
  private noteRunOutcome(run: UpdateRunWire | null): void {
    if (run === null || run.result === null || run.result === 'success') return
    clearSelfReloadTarget(this.storage === undefined ? undefined : this.storage)
  }

  /**
   * Retry a failed run: replay `apply` while a two-phase staged marker
   * survived, and prepare (or restart the one-shot flow) otherwise.
   */
  retry(): void {
    const run = this.store.getSnapshot().run
    if (run !== null && run.rung === 'two-phase' && run.mode === 'apply' && run.staged) this.apply()
    else this.start()
  }

  /** `[Skip this version]`: persist the dismissal and close the dialog. */
  skip(): void {
    const status = this.store.getSnapshot().status
    const version = status?.latest?.version
    if (version === undefined || this.store.getSnapshot().busy) return
    this.update({ busy: true, actionError: null })
    // The descriptor names its single parameter `request`; the args object
    // must mirror that name (see the rpc.ts descriptor table).
    void this.rpc('updateCheck.dismiss', { request: { version } }).then((result) => {
      if (this.disposed) return
      if (!result.ok) {
        this.update({ busy: false, actionError: result.message })
        return
      }
      this.update({
        busy: false,
        status: result.value as UpdateCheckStatusWire,
        dialogOpen: false,
      })
    })
  }

  /**
   * `[Cancel]`: ask the host to stop the live run through the engine's own
   * cancel. A `cancelled` outcome becomes the current record (the dialog then
   * shows the cancelled state with Retry); `refused` surfaces the engine's
   * message; `noop` re-reads the run.
   */
  cancel(): void {
    if (this.store.getSnapshot().busy) return
    this.update({ busy: true, actionError: null })
    void this.rpc('updateCheck.cancel', {}).then((result) => {
      if (this.disposed) return
      if (!result.ok) {
        this.update({ busy: false, actionError: result.message })
        return
      }
      const outcome = result.value as UpdateCancelOutcomeWire
      if (outcome.status === 'cancelled') {
        this.update({
          busy: false,
          run: outcome.record,
          progress: progressFromPoll(this.store.getSnapshot().status, outcome.record, this.store.getSnapshot().progress),
        })
        this.stopRunPollIfIdle()
        return
      }
      if (outcome.status === 'refused' || outcome.status === 'failed') {
        this.update({ busy: false, actionError: outcome.message })
        return
      }
      // Nothing live any more: converge on the current host state.
      this.update({ busy: false })
      void this.refreshRun()
    })
  }

  /** Dismiss the one-time toast. */
  toastDone(): void {
    this.update({ toastVersion: null })
  }

  /**
   * A connection generation was established: after an update's switch this is
   * how the page learns the service is back. Completion is judged by the
   * install version changing, not by the reconnect itself, so this read
   * bypasses the focus gap (a reconnect is a real event, not pointer chatter)
   * and starts the bounded identity watch: a restarted service may need a few
   * seconds before it serves the new identity.
   */
  onConnectionReset(): void {
    // The Host answered again: the restart window is over. Clear the notice
    // before re-reading so a recovered service never keeps the "did not come
    // back" message, and let the run/status reads decide the outcome.
    this.switchStartedAt = null
    if (this.store.getSnapshot().notice !== null) this.update({ notice: null })
    // A reconnect is a real event: the run may have finished (or the service
    // restarted mid-switch) while the socket was down, so re-read the run
    // regardless of a pending marker — this is what clears a stale
    // "updating" pill after a successful update.
    void this.refreshRun()
    if (this.pending === undefined) return
    void this.refreshStatus(true, true)
    this.startReloadWatch()
  }

  /**
   * One status read, single-flight and gap-limited for trigger calls.
   * @param trigger - whether this read came from a focus/visibility trigger.
   * @param force - bypass the trigger gap (mount and reconnect reads).
   */
  refreshStatus(trigger = false, force = false): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const at = this.now()
    if (trigger && !force && at - this.lastTriggerAt < TRIGGER_MIN_GAP_MS) return Promise.resolve()
    if (trigger) this.lastTriggerAt = at
    if (this.statusInFlight !== null) return this.statusInFlight
    this.statusInFlight = this.rpc('updateCheck.status', {}).then((result) => {
      if (this.disposed || !result.ok) return
      const status = result.value as UpdateCheckStatusWire
      const current = this.store.getSnapshot()
      const progress = current.streaming
        ? current.progress
        : progressFromPoll(status, current.run, current.progress)
      this.update({ status, progress })
      // Every release-showing surface reads this one identity, so General
      // settings cannot disagree with the update dialog / `dsh --version`.
      publishClientReleaseIdentity(status.current)
      this.maybeCompleteUpdate()
      // The served install is current but the store still reads a run as
      // executing: that run record is stale (the success write may have been
      // missed across a restart). Reconcile it now instead of waiting for a
      // user interaction.
      const run = this.store.getSnapshot().run
      if (status.state === 'current' && run !== null && isExecutingPhase(run.phase)) void this.refreshRun()
    }).finally(() => { this.statusInFlight = null })
    return this.statusInFlight
  }

  /** One run read; starts/stops the run poll from the result (prepared never polls). */
  refreshRun(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.runInFlight !== null) return this.runInFlight
    this.runInFlight = this.rpc('updateCheck.run', {}).then((result) => {
      if (this.disposed) return
      if (!result.ok) {
        // A dead Host fails every read; keep the restart-window deadline
        // moving so the UI stops claiming a step that is not progressing.
        this.noteSwitchProgress(this.store.getSnapshot().run)
        return
      }
      const run = result.value === null || result.value === undefined ? null : result.value as UpdateRunWire
      this.runLoaded = true
      const current = this.store.getSnapshot()
      const progress = current.streaming
        ? current.progress
        : progressFromPoll(current.status, run, current.progress)
      this.update({ run, progress })
      this.noteRunOutcome(run)
      this.maybeCompleteUpdate()
      this.noteSwitchProgress(run)
      this.syncRunPoll(run)
      if (run !== null && run.result === 'success') this.startReloadWatch()
    }).finally(() => { this.runInFlight = null })
    return this.runInFlight
  }

  /**
   * Track the switch/restart window. Entering the switch step publishes
   * `restarting` immediately, so a dropped connection no longer freezes the
   * dialog on "Step 8/9 switch…"; after {@link SWITCH_TIMEOUT_MS} without a
   * completed read the notice flips to `lost` and names the recovery command.
   * A persisted run record is enough here: while the Host is down its phase
   * cannot change, and the run poll keeps the deadline evaluated.
   */
  private noteSwitchProgress(run: UpdateRunWire | null): void {
    if (run === null || !isExecutingPhase(run.phase)) {
      this.switchStartedAt = null
      if (this.store.getSnapshot().notice !== null) this.update({ notice: null })
      return
    }
    const inSwitch = run.step >= APPLY_SWITCH_STEP
      && (run.phase === 'applying' || run.rung === 'one-shot')
    if (!inSwitch) return
    const now = this.now()
    if (this.switchStartedAt === null) {
      this.switchStartedAt = now
      if (this.store.getSnapshot().notice !== 'restarting') this.update({ notice: 'restarting' })
      return
    }
    if (this.store.getSnapshot().notice !== 'lost' && now - this.switchStartedAt > SWITCH_TIMEOUT_MS) {
      this.update({ notice: 'lost' })
    }
  }

  /** Apply one pushed frame: status, run, and monotonic progress in one update. */
  private applyStreamFrame(frame: UpdateProgressFrameWire): void {
    if (this.disposed) return
    const status = frame.status
    const run = frame.run
    const progress = clampProgress(this.store.getSnapshot().progress, frame.progress)
    this.runLoaded = true
    this.update({ status, run, progress, streaming: true })
    publishClientReleaseIdentity(status.current)
    this.noteRunOutcome(run)
    this.maybeCompleteUpdate()
    this.noteSwitchProgress(run)
    this.syncRunPoll(run)
    if (run !== null && run.result === 'success') this.startReloadWatch()
  }

  /** Toggle the stream flag; on loss start the 1 s polling fallback for a live run. */
  private setStreaming(streaming: boolean): void {
    if (this.disposed) return
    if (this.store.getSnapshot().streaming !== streaming) this.update({ streaming })
    if (!streaming) {
      const run = this.store.getSnapshot().run
      if (run !== null && isExecutingPhase(run.phase)) this.ensureRunPoll()
    }
  }

  /** Keep the 1 s fallback poll running only while no stream supplies live updates. */
  private syncRunPoll(run: UpdateRunWire | null): void {
    if (run !== null && isExecutingPhase(run.phase) && !this.store.getSnapshot().streaming) this.ensureRunPoll()
    else this.stopRunPollIfIdle()
  }

  /** Record the pre-run version so the post-switch reload can be detected. */
  private pinPending(status: UpdateCheckStatusWire | null, run: UpdateRunWire | null): void {
    const marker: PendingMarker = {
      from: status === null ? '' : status.current.version,
      target: run === null ? '' : run.target,
    }
    this.pending = marker
    this.writeMarker(PENDING_KEY, marker)
  }

  /** Reload and announce the new version once the server reports it. */
  private maybeCompleteUpdate(): void {
    const { status, run } = this.store.getSnapshot()
    if (this.pending === undefined || status === null || !this.runLoaded) return
    // Never complete while the engine process is still executing (e.g. self-check or retention pruning).
    if (run !== null && isExecutingPhase(run.phase)) return

    const version = (run !== null && run.result === 'success' && run.target !== '')
      ? run.target
      : status.current.version
    const reached = this.pending.from !== '' && version !== '' && version !== this.pending.from
    const succeeded = run !== null && run.result === 'success'
    if (!reached && !succeeded) return
    if (version === '') return
    this.writeMarker(TOAST_KEY, { version })
    this.writeMarker(PENDING_KEY, undefined)
    this.pending = undefined
    this.switchStartedAt = null
    if (this.store.getSnapshot().notice !== null) this.update({ notice: null })
    this.update({ toastVersion: version })
    // This controller never reloads: the single reload surface is the built-in
    // release prompt (HostReleasePrompt), which reloads the initiator tab once
    // via the self-reload marker and prompts every other tab.
    this.stopReloadWatch()
  }

  /**
   * Re-read the identity every {@link RELOAD_WATCH_TICK_MS} for at most
   * {@link RELOAD_WATCH_MS} after a terminal success or a reconnect with a
   * pending update. The status read feeds the existing completion check; the
   * watch never extends itself and is disposed with the plugin.
   */
  private startReloadWatch(): void {
    if (this.disposed || this.reloadHandle !== null) return
    this.reloadDeadline = this.now() + RELOAD_WATCH_MS
    this.reloadHandle = this.timers.setInterval(() => {
      if (this.disposed || this.now() > this.reloadDeadline) {
        this.stopReloadWatch()
        return
      }
      void this.refreshStatus(true, true)
    }, RELOAD_WATCH_TICK_MS)
  }

  private stopReloadWatch(): void {
    if (this.reloadHandle !== null) {
      this.timers.clearInterval(this.reloadHandle)
      this.reloadHandle = null
    }
  }

  private ensureRunPoll(): void {
    if (this.disposed || this.runHandle !== null) return
    this.runHandle = this.timers.setInterval(() => { void this.refreshRun() }, this.runIntervalMs)
  }

  private stopRunPollIfIdle(): void {
    const { run } = this.store.getSnapshot()
    // Only an executing engine changes the record; prepared waits for the
    // user's restart and a terminal record never changes again.
    if (run !== null && isExecutingPhase(run.phase)) return
    if (this.runHandle !== null) {
      this.timers.clearInterval(this.runHandle)
      this.runHandle = null
    }
  }

  private onStatusTick(): void {
    if (this.doc?.visibilityState === 'hidden') return
    void this.refreshStatus()
  }

  private readonly onVisibility = (): void => {
    if (this.doc?.visibilityState === 'hidden') return
    void this.refreshStatus(true)
  }

  private readonly onFocus = (): void => {
    void this.refreshStatus(true)
  }

  private update(change: Partial<UpdateUiState>): void {
    this.store.update((state) => { Object.assign(state, change) })
  }

  private writeMarker(key: string, marker: { version: string } | PendingMarker | undefined): void {
    if (this.storage === undefined) return
    try {
      if (marker === undefined) this.storage.removeItem(key)
      else this.storage.setItem(key, JSON.stringify(marker))
    } catch {
      // A full or unavailable storage only loses cross-reload memory.
    }
  }
}
