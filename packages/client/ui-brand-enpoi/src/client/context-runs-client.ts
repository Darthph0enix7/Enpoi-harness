/**
 * Client read model for the per-session "Context runs" list.
 *
 * The runs are derived host-side from the durable session log (the same
 * compaction transaction facts the transcript's context card renders) and read
 * through the diagnostics Remote, so a persisted session lists without being
 * made live. A click scrolls the transcript to that card's anchor.
 */

/** One context/compaction run as the panel and header list render it. */
export interface ContextRunView {
  readonly compactionId: string
  /** Summary event seq; matches the transcript card's `data-compaction-seq`. */
  readonly seq: number
  readonly time: number
  readonly trigger: string
  readonly provider?: string
  readonly model?: string
  readonly durationMs?: number
  readonly tokensBefore?: number
  readonly tokensAfter?: number
  readonly ok: boolean
  readonly compartments: number
  /** Whether a Keeper model produced the compartments (vs deterministic). */
  readonly keeper?: boolean
  /** Whether the Keeper attempt failed and fell back to deterministic. */
  readonly keeperFailed?: boolean
  /** Failure facts when every Keeper link failed. */
  readonly keeperFailure?: { provider?: string; model?: string; reason: string }
}

/** `diagnostics.contextRuns` answer. */
export interface ContextRunsAnswer {
  readonly available: boolean
  readonly runs: readonly ContextRunView[]
}

let rpcSeq = 0

/** Read one session's context runs through the diagnostics Remote. Never throws. */
export async function fetchContextRuns(sessionId: string): Promise<ContextRunsAnswer | undefined> {
  try {
    rpcSeq += 1
    const res = await fetch('/api/diagnostics.contextRuns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method: 'diagnostics.contextRuns',
        rpcId: `context-runs-${rpcSeq}`,
        payload: { args: { request: { sessionId } } },
      }),
    })
    if (!res.ok) return undefined
    const json = await res.json() as { result?: { ok?: boolean; value?: ContextRunsAnswer } }
    if (json.result?.ok !== true || json.result.value === undefined) return undefined
    const value = json.result.value
    return { available: value.available === true, runs: Array.isArray(value.runs) ? value.runs : [] }
  } catch {
    return undefined
  }
}

/**
 * Scroll the transcript to the context card for one summary seq. Returns false
 * when the card is outside the currently loaded window.
 * @param seq - the card's `data-compaction-seq` anchor.
 */
export function scrollToContextCard(seq: number): boolean {
  if (typeof document === 'undefined') return false
  const target = document.querySelector(`[data-compaction-seq="${seq}"]`)
  if (target === null) return false
  target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  if (target instanceof HTMLElement) {
    target.classList.add('context-run-flash')
    window.setTimeout(() => { target.classList.remove('context-run-flash') }, 1_200)
  }
  return true
}
