/**
 * Client half of the host `/system-analysis` routes and the frame-wide chip
 * store. The wire is validated at this boundary: a response that is not the
 * expected envelope becomes a displayable failure message, never an exception
 * in the chip, and a percentage is clamped to the 0..100 the bar can render.
 * Nothing here starts a run on its own: only the setup wizard's agents step
 * sends `start`, and the chip store follows a run already in flight, shows the
 * stored profile for the decision, or stays hidden. A stored profile with no
 * decision that a load finds after a host restart shows the review once and
 * fire-and-forget records `seen`, so the next load stays hidden.
 * @module ui-settings-models/system-analysis
 */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  SYSTEM_ANALYSIS_NOTICE_FIELD, SYSTEM_ANALYSIS_NOTICE_VERSION,
} from '../onboarding-copy.ts'

/** One analysis run as the chip renders it. */
export interface SystemAnalysisView {
  state: 'idle' | 'running' | 'succeeded' | 'failed'
  stage: string
  stageIndex: number
  stageCount: number
  pct: number
  error?: string
  /** Whether a profile document is stored right now. */
  hasProfile: boolean
  /**
   * The operator's recorded decision, or null when none was recorded. `seen`
   * is the one-time marker that retires an ignored review: the profile stays,
   * the chip hides.
   */
  decision: 'seen' | 'accepted' | 'rejected' | null
}

/** Why one analysis call failed, before the chip localizes it. */
export type SystemAnalysisFailure =
  /** The route answered a non-OK status. */
  | { kind: 'service'; status: number }
  /** The route answered `ok: false` with an optional host diagnostic. */
  | { kind: 'rejected'; message?: string }
  /** The route answered a payload this client does not understand. */
  | { kind: 'payload' }
  /** The request itself failed (network, abort). */
  | { kind: 'transport'; message: string }

/** One RPC outcome at this module's wire boundary. */
export type SystemAnalysisRpcResult<T> = { ok: true; value: T } | { ok: false; failure: SystemAnalysisFailure }

/** The host calls the chip makes. */
export interface SystemAnalysisApi {
  start: () => Promise<SystemAnalysisRpcResult<SystemAnalysisView>>
  status: () => Promise<SystemAnalysisRpcResult<SystemAnalysisView>>
  context: () => Promise<SystemAnalysisRpcResult<string | null>>
  accept: () => Promise<SystemAnalysisRpcResult<SystemAnalysisView>>
  reject: () => Promise<SystemAnalysisRpcResult<SystemAnalysisView>>
  /** Record the one-time `seen` marker for an ignored review; idempotent. */
  seen: () => Promise<SystemAnalysisRpcResult<SystemAnalysisView>>
}

/** Snapshot rendered by the chip. */
export interface SystemAnalysisState {
  /**
   * Hidden until the machine needs something from the operator: `running`
   * shows the stage rail, `ready` awaits a decision, and `failed` carries the
   * reason with a retry.
   */
  phase: 'hidden' | 'running' | 'ready' | 'failed'
  stage: string
  stageIndex: number
  stageCount: number
  pct: number
  /** Dynamic failure reason (a host diagnostic or a transport error), or null. */
  error: string | null
  /** Static failure kind the chip localizes; null when `error` carries the reason. */
  errorCode: 'service' | 'rejected' | 'payload' | null
  /** Whether the results panel is open. */
  open: boolean
  /** Stored profile text once the panel fetched it. */
  text: string | null
  /** A decision write is in flight. */
  busy: boolean
  /**
   * The operator dismissed this notice through the durable one-time marker.
   * A dismissed notice stays hidden for ready and failed states; an explicit
   * run the wizard starts still shows its live progress.
   */
  noticeDismissed: boolean
}

/** How often the chip polls a running analysis. */
const POLL_MS = 300

/**
 * Clamp one wire percentage into the 0..100 the progress bar renders. The host
 * derives its own bounded values; a malformed or older payload must still never
 * paint a bar past its track.
 * @param value - percentage as the host reported it.
 * @returns an integer in 0..100.
 */
export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

/** Parse an analysis job payload, dropping unknown fields. */
function parseJob(value: unknown): SystemAnalysisView | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const job = value as Record<string, unknown>
  const state = job.state
  if (state !== 'idle' && state !== 'running' && state !== 'succeeded' && state !== 'failed') return undefined
  const decision = job.decision
  return {
    state,
    stage: typeof job.stage === 'string' ? job.stage : '',
    stageIndex: typeof job.stageIndex === 'number' ? Math.max(0, Math.floor(job.stageIndex)) : 0,
    stageCount: typeof job.stageCount === 'number' ? Math.max(0, Math.floor(job.stageCount)) : 0,
    pct: typeof job.pct === 'number' ? clampPct(job.pct) : 0,
    hasProfile: job.hasProfile === true,
    decision: decision === 'seen' || decision === 'accepted' || decision === 'rejected' ? decision : null,
    ...typeof job.error === 'string' ? { error: job.error } : {},
  }
}

/**
 * Call one analysis route.
 * @param path - route suffix.
 * @returns the parsed job, or a classified failure.
 */
async function call(path: 'start' | 'status' | 'accept' | 'reject' | 'seen'): Promise<SystemAnalysisRpcResult<SystemAnalysisView>> {
  try {
    const response = await fetch(`/system-analysis/${path}`, {
      method: path === 'status' ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    if (!response.ok) return { ok: false, failure: { kind: 'service', status: response.status } }
    const body = await response.json() as { ok?: unknown; job?: unknown; message?: unknown }
    if (body.ok !== true) {
      return { ok: false, failure: { kind: 'rejected', ...typeof body.message === 'string' ? { message: body.message } : {} } }
    }
    const job = parseJob(body.job)
    return job === undefined
      ? { ok: false, failure: { kind: 'payload' } }
      : { ok: true, value: job }
  } catch (error) {
    return { ok: false, failure: { kind: 'transport', message: error instanceof Error ? error.message : String(error) } }
  }
}

/**
 * Read the stored profile document.
 * @returns the document text (null before a successful run), or a classified failure.
 */
async function readContext(): Promise<SystemAnalysisRpcResult<string | null>> {
  try {
    const response = await fetch('/system-analysis/context', { method: 'GET' })
    if (!response.ok) return { ok: false, failure: { kind: 'service', status: response.status } }
    const body = await response.json() as { ok?: unknown; text?: unknown; message?: unknown }
    if (body.ok !== true) {
      return { ok: false, failure: { kind: 'rejected', ...typeof body.message === 'string' ? { message: body.message } : {} } }
    }
    return { ok: true, value: typeof body.text === 'string' ? body.text : null }
  } catch (error) {
    return { ok: false, failure: { kind: 'transport', message: error instanceof Error ? error.message : String(error) } }
  }
}

/** The host analysis calls the chip makes. */
export const systemAnalysisApi: SystemAnalysisApi = {
  start: () => call('start'),
  status: () => call('status'),
  context: () => readContext(),
  accept: () => call('accept'),
  reject: () => call('reject'),
  seen: () => call('seen'),
}

/** Coordinates the chip's status read, poll, and decision. */
export class SystemAnalysisStore {
  /** uSES-safe state source the chip renders from. */
  readonly store: SnapshotStore<SystemAnalysisState> = createSnapshotStore<SystemAnalysisState>({
    phase: 'hidden',
    stage: '',
    stageIndex: 0,
    stageCount: 0,
    pct: 0,
    error: null,
    errorCode: null,
    open: false,
    text: null,
    busy: false,
    noticeDismissed: false,
  })

  private poll: ReturnType<typeof setInterval> | undefined

  /** Whether this page session already recorded the one-time `seen` marker. */
  private seenRequested = false

  /** Stop following the durable notice scope. */
  private unwatchNotice: (() => void) | undefined

  /**
   * @param api - the host analysis calls.
   * @param notice - the durable `ui-settings-general` scope that carries the
   *   one-time dismissal marker; omitted, the notice has no persistence.
   */
  constructor(
    private readonly api: SystemAnalysisApi,
    private readonly notice?: ConfigForm<Record<string, unknown>>,
  ) {
    if (notice !== undefined) {
      this.unwatchNotice = notice.subscribe(() => { this.deriveNotice() })
      this.deriveNotice()
    }
  }

  /**
   * Read the current state and follow a run already in flight. A stored
   * profile shows the review surface once: this load keeps it visible and
   * fire-and-forget records `seen`, so every later load stays hidden without
   * touching the files. A machine without a profile stays hidden. A Host that
   * does not mount the analysis routes (a profile that disables the plugin)
   * answers 404 and is treated as "nothing to offer" instead of an error
   * notice. Nothing here starts a run.
   * @returns settlement after the first status answer is applied.
   */
  async load(): Promise<void> {
    const result = await this.api.status()
    if (!result.ok) {
      if (this.routesMissing(result.failure)) {
        this.hideUnavailable()
        return
      }
      this.fail(result.failure)
      return
    }
    this.apply(result.value)
    // The seen write is fire-and-forget on purpose: a refusal or a slow route
    // must not change what this session shows, it only leaves the review for
    // the next load. A settled run answers too, so reloads against a live host
    // retire the review instead of re-showing it.
    if ((result.value.state === 'idle' || result.value.state === 'succeeded')
      && result.value.hasProfile && result.value.decision === null) this.markSeen()
    if (result.value.state === 'running') this.follow()
  }

  /** Start the run, or adopt the one already in flight. */
  async start(): Promise<void> {
    const result = await this.api.start()
    if (!result.ok) {
      if (this.routesMissing(result.failure)) {
        this.hideUnavailable()
        return
      }
      this.fail(result.failure)
      return
    }
    this.apply(result.value)
    if (result.value.state === 'running') this.follow()
  }

  /** Fetch the stored document and open the results panel. */
  async open(): Promise<void> {
    const result = await this.api.context()
    if (!result.ok) {
      this.fail(result.failure)
      return
    }
    this.store.update((state) => {
      state.open = true
      state.text = result.value
    })
  }

  /** Keep the document and record the acceptance. */
  async accept(): Promise<void> {
    await this.decide('accept')
  }

  /** Remove the document, record the rejection, and fall back to the default prompt. */
  async reject(): Promise<void> {
    await this.decide('reject')
  }

  /** Dismiss the open panel by accepting; a closed chip is left alone. */
  async dismiss(): Promise<void> {
    if (!this.store.getSnapshot().open) return
    await this.accept()
  }

  /**
   * Dismiss the ready or failed notice for good. The local phase hides at
   * once (there is nothing left to block the app), and the durable
   * `ui-settings-general` marker keeps it hidden on later loads. A Host that
   * refuses the write still leaves this session quiet: the notice is an
   * advisory, never a gate.
   * @returns settlement after the local hide; the write is not awaited.
   */
  async dismissNotice(): Promise<void> {
    this.store.update((state) => {
      state.phase = 'hidden'
      state.open = false
      state.text = null
      state.error = null
      state.errorCode = null
      state.noticeDismissed = true
    })
    if (this.notice === undefined) return
    try {
      await this.notice.set(SYSTEM_ANALYSIS_NOTICE_FIELD, SYSTEM_ANALYSIS_NOTICE_VERSION)
    } catch {
      // A refused durable write keeps this session's local hide only.
    }
  }

  /** Retry a failed run. */
  async retry(): Promise<void> {
    await this.start()
  }

  /** Stop following a running analysis and the durable notice scope. */
  dispose(): void {
    if (this.poll !== undefined) clearInterval(this.poll)
    this.poll = undefined
    this.unwatchNotice?.()
    this.unwatchNotice = undefined
  }

  /** Whether a failure means the Host does not mount the analysis routes. */
  private routesMissing(failure: SystemAnalysisFailure): boolean {
    return failure.kind === 'service' && failure.status === 404
  }

  /** Treat a Host without the analysis routes as offering nothing. */
  private hideUnavailable(): void {
    this.store.update((state) => {
      state.phase = 'hidden'
      state.open = false
      state.text = null
      state.error = null
      state.errorCode = null
    })
  }

  /** Fold the durable dismissal marker into render state. */
  private deriveNotice(): void {
    const dismissed = this.notice?.getSnapshot().value?.[SYSTEM_ANALYSIS_NOTICE_FIELD] === SYSTEM_ANALYSIS_NOTICE_VERSION
    this.store.update((state) => {
      state.noticeDismissed = dismissed
      if (dismissed && state.phase !== 'running' && state.phase !== 'hidden') {
        state.phase = 'hidden'
        state.open = false
        state.text = null
      }
    })
  }

  /**
   * Record the one-time `seen` marker for a stored undecided profile, at most
   * once per page session. The response is deliberately ignored: the current
   * session keeps the ready surface, only later loads read the marker.
   */
  private markSeen(): void {
    if (this.seenRequested) return
    this.seenRequested = true
    void this.api.seen()
  }

  private async decide(action: 'accept' | 'reject'): Promise<void> {
    this.store.update((state) => { state.busy = true })
    const result = action === 'accept' ? await this.api.accept() : await this.api.reject()
    this.store.update((state) => { state.busy = false })
    if (!result.ok) {
      this.fail(result.failure)
      return
    }
    this.store.update((state) => {
      state.phase = 'hidden'
      state.open = false
      state.text = null
      state.error = null
    })
  }

  private apply(view: SystemAnalysisView): void {
    this.store.update((state) => {
      state.stage = view.stage
      state.stageIndex = view.stageIndex
      state.stageCount = view.stageCount
      state.pct = view.pct
      state.error = view.error ?? null
      state.errorCode = null
      if (view.state === 'running') {
        state.phase = 'running'
        state.open = false
        state.text = null
        return
      }
      if (view.state === 'failed') {
        state.phase = state.noticeDismissed ? 'hidden' : 'failed'
        state.open = false
        return
      }
      if (view.state === 'succeeded') {
        // A stored profile pending a decision is the review surface; one that
        // already carries a decision is settled and keeps no chrome. A settled
        // run whose document is gone (rejected, or removed by hand) stays
        // hidden until the setup wizard starts another run. A dismissed notice
        // stays hidden too.
        state.phase = view.hasProfile && view.decision === null && !state.noticeDismissed ? 'ready' : 'hidden'
        return
      }
      // Idle: nothing to follow here, but the host runner is process-local, so
      // after a restart an idle answer with a stored profile and no recorded
      // decision still awaits the same review — `load` shows it this once and
      // retires it with `seen`. Every other idle (no profile, or already
      // decided or seen) stays hidden; the setup wizard's agents step owns
      // starting a run.
      state.phase = view.hasProfile && view.decision === null && !state.noticeDismissed ? 'ready' : 'hidden'
    })
  }

  private fail(failure: SystemAnalysisFailure): void {
    this.store.update((state) => {
      state.phase = state.noticeDismissed ? 'hidden' : 'failed'
      state.open = false
      if (failure.kind === 'transport') {
        state.error = failure.message
        state.errorCode = null
        return
      }
      state.error = failure.kind === 'rejected' ? failure.message ?? null : null
      state.errorCode = failure.kind
    })
  }

  private follow(): void {
    if (this.poll !== undefined) return
    this.poll = setInterval(() => {
      void this.api.status().then((result) => {
        if (!result.ok) return
        this.apply(result.value)
        if (result.value.state !== 'running' && this.poll !== undefined) {
          clearInterval(this.poll)
          this.poll = undefined
        }
      })
    }, POLL_MS)
  }
}
