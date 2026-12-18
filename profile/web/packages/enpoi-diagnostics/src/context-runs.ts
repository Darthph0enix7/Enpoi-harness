/**
 * Derive the per-session "Context runs" list from a durable session log.
 *
 * A run is one compaction transaction (`compaction/start` → `compaction/summary`
 * → `compaction/end`, with the log-only `compaction/telemetry` record adding the
 * trigger and measured tokens). The v2 fold also appends `context/compartment`
 * events inside the transaction, which are counted as the run's compartments.
 * The list is the same data the transcript's context card renders, so a click
 * can scroll to it.
 *
 * @module dsh-enpoi-diagnostics/context-runs
 */

/** One context/compaction run as the panel and header list render it. */
export interface ContextRunView {
  /** Compaction identity (the transcript card groups by this). */
  compactionId: string
  /** Summary event seq — the transcript card's scroll anchor (`data-compaction-seq`). */
  seq: number
  /** Epoch ms of the run's summary (falls back to its start). */
  time: number
  /** Trigger class that selected the transaction. */
  trigger: string
  /** Route that answered, when known. */
  provider?: string
  model?: string
  /** Wall-clock duration in milliseconds. */
  durationMs?: number
  /** Prompt tokens before the cut. */
  tokensBefore?: number
  /** Prompt tokens after the cut. */
  tokensAfter?: number
  /** Whether the transaction completed without an error. */
  ok: boolean
  /** Compartments appended during the transaction. */
  compartments: number
  /** Whether a Keeper model produced the compartments (vs deterministic). */
  keeper: boolean
  /** Whether the Keeper attempt failed and fell back to deterministic. */
  keeperFailed?: boolean
  /** Failure facts when every Keeper link failed. */
  keeperFailure?: { provider?: string; model?: string; reason: string }
}

/** Structural slice of one session event. */
export interface ContextRunEvent {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** One open transaction while folding the log. */
interface OpenRun {
  id: string
  startSeq?: number
  startTime?: number
  summarySeq?: number
  summaryTime?: number
  provider?: string
  model?: string
  trigger?: string
  durationMs?: number
  tokensBefore?: number
  tokensAfter?: number
  endSeq?: number
  endTime?: number
  errored?: boolean
  /** Compartments counted while this transaction was open. */
  compartments?: number
  /** Whether any compartment of this run was produced by the Keeper. */
  keeper?: boolean
  /** Route of the Keeper compartment (`provider/model`), when one named it. */
  route?: string
  /** Visible Keeper failure facts from fold telemetry. */
  keeperFailure?: { provider?: string; model?: string; reason: string }
}

/** Incremental fold state for one session's context runs. */
export interface ContextRunsState {
  readonly byId: Map<string, OpenRun>
  activeId?: string | undefined
  /**
   * Compartments appended before their transaction opened. The v2 fold writes
   * `context/compartment` rows while applying the prepared payload, BEFORE it
   * appends `compaction/start`; they belong to the transaction that opens next.
   */
  pending?: { compartments: number; keeper: boolean; route?: string } | undefined
  /** Highest event seq folded into this state, for contiguous live updates. */
  seq: number
}

/** Fresh incremental fold state. */
export function createContextRunsState(): ContextRunsState {
  return { byId: new Map(), seq: -1 }
}

/**
 * Fold one session event into an incremental run state.
 *
 * The live diagnostics service calls this from `session/event`, so a panel
 * poll after the first read never clones the whole log again. Events that are
 * not compaction/compartment rows are ignored at the boundary.
 * @param state - incremental state to mutate.
 * @param event - one durable session event.
 */
export function applyContextRunEvent(state: ContextRunsState, event: ContextRunEvent): void {
  if (event.seq <= state.seq) return
  state.seq = event.seq
  if (event.type === 'context/compartment') {
    const compartment = isRecord(event.data) && isRecord(event.data.compartment) ? event.data.compartment : undefined
    const keeper = compartment?.tier === 'keeper' || compartment?.deterministic === false
    const route = text(compartment?.sourceRoute)
    if (state.activeId !== undefined) {
      const active = state.byId.get(state.activeId)
      if (active !== undefined) {
        active.compartments = (active.compartments ?? 0) + 1
        if (keeper) active.keeper = true
        if (route !== undefined && active.route === undefined) active.route = route
      }
    } else {
      const pending = state.pending ?? { compartments: 0, keeper: false }
      pending.compartments += 1
      if (keeper) pending.keeper = true
      if (route !== undefined && pending.route === undefined) pending.route = route
      state.pending = pending
    }
    return
  }
  if (event.type !== 'compaction/start' && event.type !== 'compaction/summary'
    && event.type !== 'compaction/end' && event.type !== 'compaction/telemetry') return
  if (!isRecord(event.data)) return
  const id = text(event.data.compactionId)
  if (id === undefined) return
  let run = state.byId.get(id)
  if (run === undefined) {
    run = { id }
    state.byId.set(id, run)
  }
  if (event.type === 'compaction/start') {
    run.startSeq ??= event.seq
    run.startTime ??= event.time
    const pending = state.pending
    if (pending !== undefined) {
      run.compartments = (run.compartments ?? 0) + pending.compartments
      if (pending.keeper) run.keeper = true
      if (pending.route !== undefined && run.route === undefined) run.route = pending.route
      state.pending = undefined
    }
    state.activeId = id
  } else if (event.type === 'compaction/summary') {
    run.summarySeq = event.seq
    run.summaryTime = event.time
    run.provider = text(event.data.provider)
    run.model = text(event.data.model)
    if (run.provider !== undefined || run.model !== undefined) run.keeper = true
  } else if (event.type === 'compaction/end') {
    run.endSeq = event.seq
    run.endTime = event.time
    run.errored = text(event.data.error) !== undefined
    if (state.activeId === id) state.activeId = undefined
  } else if (event.data.phase !== 'after' || run.trigger === undefined) {
    // Keep the transaction-time record; the lazy `after` phase carries only
    // cache counters and must not overwrite the trigger/tokens/duration.
    run.trigger = text(event.data.trigger) ?? run.trigger
    run.durationMs = number(event.data.durationMs) ?? run.durationMs
    run.tokensBefore = number(event.data.totalTokensBefore) ?? run.tokensBefore
    run.tokensAfter = number(event.data.projectedTokensAfter) ?? number(event.data.totalTokensAfter) ?? run.tokensAfter
    const failure = isRecord(event.data.keeperFailure) ? event.data.keeperFailure : undefined
    if (failure !== undefined) {
      const reason = text(failure.reason)
      if (reason !== undefined) {
        const provider = text(failure.provider)
        const model = text(failure.model)
        run.keeperFailure = {
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
          reason,
        }
      }
    }
  }
}

/**
 * Materialize the newest-first run list from an incremental state.
 * @param state - folded run state.
 * @returns the runs, newest first.
 */
export function contextRunsFromState(state: ContextRunsState): ContextRunView[] {
  const runs: ContextRunView[] = []
  for (const run of state.byId.values()) {
    const seq = run.summarySeq ?? run.endSeq ?? run.startSeq
    if (seq === undefined) continue
    const time = run.summaryTime ?? run.endTime ?? run.startTime
    if (time === undefined) continue
    let provider = run.provider
    let model = run.model
    if (provider === undefined && model === undefined && run.route !== undefined) {
      const slash = run.route.indexOf('/')
      if (slash > 0) {
        provider = run.route.slice(0, slash)
        model = run.route.slice(slash + 1)
      } else {
        provider = run.route
      }
    }
    const keeper = run.keeper === true || provider !== undefined || model !== undefined
    runs.push({
      compactionId: run.id,
      seq,
      time,
      trigger: run.trigger ?? 'pressure',
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(run.durationMs === undefined ? {} : { durationMs: run.durationMs }),
      ...(run.tokensBefore === undefined ? {} : { tokensBefore: run.tokensBefore }),
      ...(run.tokensAfter === undefined ? {} : { tokensAfter: run.tokensAfter }),
      ok: run.errored !== true,
      compartments: run.compartments ?? 0,
      ...(keeper ? { keeper: true } : {}),
      ...(run.keeperFailure === undefined ? {} : { keeperFailed: true, keeperFailure: run.keeperFailure }),
    })
  }
  return runs.sort((left, right) => right.time - left.time)
}

/**
 * Fold a full session log into the context-run list, newest first. A run
 * without a usable identity or position is dropped; a manual `/compact`
 * transaction is kept (its card is command-owned but the run is still listed).
 * @param events - the complete durable event list (any order).
 * @returns the runs, newest first.
 */
export function deriveContextRuns(events: readonly ContextRunEvent[]): ContextRunView[] {
  const state = createContextRunsState()
  // Single pass: sort once so a persisted log (which may arrive out of order)
  // folds exactly like the incremental live stream.
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  for (const event of ordered) applyContextRunEvent(state, event)
  return contextRunsFromState(state)
}
