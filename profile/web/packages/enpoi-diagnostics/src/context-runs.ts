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
}

/**
 * Fold a full session log into the context-run list, newest first. A run
 * without a usable identity or position is dropped; a manual `/compact`
 * transaction is kept (its card is command-owned but the run is still listed).
 * @param events - the complete durable event list (any order).
 * @returns the runs, newest first.
 */
export function deriveContextRuns(events: readonly ContextRunEvent[]): ContextRunView[] {
  const byId = new Map<string, OpenRun>()
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  for (const event of ordered) {
    if (event.type === 'compaction/start' || event.type === 'compaction/summary'
      || event.type === 'compaction/end' || event.type === 'compaction/telemetry') {
      if (!isRecord(event.data)) continue
      const id = text(event.data.compactionId)
      if (id === undefined) continue
      let run = byId.get(id)
      if (run === undefined) {
        run = { id }
        byId.set(id, run)
      }
      if (event.type === 'compaction/start') {
        run.startSeq ??= event.seq
        run.startTime ??= event.time
      } else if (event.type === 'compaction/summary') {
        run.summarySeq = event.seq
        run.summaryTime = event.time
        run.provider = text(event.data.provider)
        run.model = text(event.data.model)
      } else if (event.type === 'compaction/end') {
        run.endSeq = event.seq
        run.endTime = event.time
        run.errored = text(event.data.error) !== undefined
      } else if (event.data.phase !== 'after' || run.trigger === undefined) {
        // Keep the transaction-time record; the lazy `after` phase carries only
        // cache counters and must not overwrite the trigger/tokens/duration.
        run.trigger = text(event.data.trigger) ?? run.trigger
        run.durationMs = number(event.data.durationMs) ?? run.durationMs
        run.tokensBefore = number(event.data.totalTokensBefore) ?? run.tokensBefore
        run.tokensAfter = number(event.data.totalTokensAfter) ?? run.tokensAfter
      }
    }
  }
  const runs: ContextRunView[] = []
  for (const run of byId.values()) {
    const seq = run.summarySeq ?? run.endSeq ?? run.startSeq
    if (seq === undefined) continue
    const time = run.summaryTime ?? run.endTime ?? run.startTime
    if (time === undefined) continue
    const from = run.startSeq ?? seq
    const to = run.endSeq ?? run.summarySeq ?? seq
    let compartments = 0
    for (const event of ordered) {
      if (event.type !== 'context/compartment') continue
      if (event.seq > from && event.seq <= to) compartments += 1
    }
    runs.push({
      compactionId: run.id,
      seq,
      time,
      trigger: run.trigger ?? 'pressure',
      ...(run.provider === undefined ? {} : { provider: run.provider }),
      ...(run.model === undefined ? {} : { model: run.model }),
      ...(run.durationMs === undefined ? {} : { durationMs: run.durationMs }),
      ...(run.tokensBefore === undefined ? {} : { tokensBefore: run.tokensBefore }),
      ...(run.tokensAfter === undefined ? {} : { tokensAfter: run.tokensAfter }),
      ok: run.errored !== true,
      compartments,
    })
  }
  return runs.sort((left, right) => right.time - left.time)
}
