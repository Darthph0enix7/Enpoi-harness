/**
 * Bounded job trace (doc 113 §5): the ordered tool calls a job made, each
 * carrying the tool name, the extracted context (doc 113 §3), its outcome and
 * duration. Raw arguments and tool results never enter the trace.
 *
 * Secret redaction copies the recall indexer's pattern set
 * (`packages/context/recall/src/redact.ts`) because a profile plugin cannot
 * depend on the host tier's packages at runtime. Redaction runs on every
 * string that reaches a trace entry.
 *
 * Completeness (doc 123 §5.1 / lane w116): every `begin` increments
 * `totalSeen`, every oldest-row eviction over the cap increments `dropped`,
 * and reserved rows not yet completed are `pending`. A snapshot carries the
 * completeness metadata on a non-enumerable symbol property (props survive
 * `slice`, which the executor and core use to bound the array), so a bounded
 * trace never silently looks complete. A trace with dropped or pending calls
 * is not complete.
 *
 * @module dsh-enpoi-jarvis/trace
 */
import type { ContextRef } from './context-extract.ts'
import type { TraceCompleteness } from './protocol/types.ts'

/** Replacement marker written into redacted text (same as recall). */
export const REDACTED = '[redacted]'

/** Key-like token shapes rejected before a trace value leaves the plugin. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/gu,
  /\bghp_[A-Za-z0-9]{16,}/gu,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/gu,
  /\bAKIA[0-9A-Z]{16}\b/gu,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/gu,
  /\bBearer\s+\S{12,}/giu,
  /(?<=(?:api(?:_|-)?key|token|secret|password|passwd|authorization)"?\s*[=:]\s*"?)[^\s,;'"]{6,}/giu,
]

/**
 * Replace every credential-shaped token with {@link REDACTED}; a URL's
 * userinfo is masked first so `https://user:pass@host` cannot leak either.
 * @param text - candidate text.
 * @returns redacted text.
 */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  let output = text.replace(/(\bhttps?:\/\/)([^/\s@]+)@/giu, `$1${REDACTED}@`)
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, REDACTED)
  return output
}

/** One context entry accepted by a trace row; optional source is provenance (lane w116). */
export interface TraceContextRef extends ContextRef {
  readonly source?: string
}

/** One ordered tool-call trace row (provisional job.result.trace member). */
export interface JobTraceEntry {
  readonly tool: string
  readonly context: readonly TraceContextRef[]
  readonly outcome: 'ok' | 'error'
  readonly durationMs: number
}

/** Symbol under which a snapshot array carries its completeness metadata. */
const COMPLETENESS_KEY = Symbol.for('dsh.enpoi.jarvis.traceCompleteness')

/**
 * Array subclass used for trace snapshots. `slice` (used by both the session
 * executor and WorkerCore to bound `trace[]`) returns the same subclass with
 * the completeness metadata copied via non-enumerable symbol property, so the
 * metadata follows the sliced array without changing its JSON shape.
 */
export class TraceSnapshot extends Array<JobTraceEntry> {
  static override get [Symbol.species](): ArrayConstructor {
    return TraceSnapshot as unknown as ArrayConstructor
  }

  override slice(start?: number, end?: number): TraceSnapshot {
    const copy = super.slice(start, end) as TraceSnapshot
    const meta = completenessOf(this)
    if (meta !== undefined) defineCompleteness(copy, meta)
    return copy
  }
}

function defineCompleteness(target: TraceSnapshot, meta: TraceCompleteness): void {
  Object.defineProperty(target, COMPLETENESS_KEY, {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: false,
  })
}

function completenessOf(target: unknown): TraceCompleteness | undefined {
  if (target === null || typeof target !== 'object') return undefined
  const value = (target as Record<symbol, unknown>)[COMPLETENESS_KEY]
  if (value === null || typeof value !== 'object') return undefined
  const row = value as Partial<TraceCompleteness>
  if (
    typeof row.totalSeen !== 'number' || typeof row.dropped !== 'number' || typeof row.pending !== 'number'
    || typeof row.returned !== 'number' || typeof row.complete !== 'boolean' || typeof row.coverage !== 'number'
  ) return undefined
  return row as TraceCompleteness
}

/**
 * Read trace completeness metadata carried by a recorder snapshot (or any
 * slice of it). Returns undefined for a plain array that carries no metadata
 * (the caller must then treat completeness as unknown, not proven).
 * @param trace - snapshot array returned by `Executor.traceFor`.
 * @returns completeness metadata, or undefined when absent.
 */
export function traceCompletenessOf(trace: unknown): TraceCompleteness | undefined {
  return completenessOf(trace)
}

/** Bounded trace accumulator for one job (stable in start order). */
export class TraceRecorder {
  private nextSeq = 0
  private totalSeen = 0
  private dropped = 0
  private readonly rows = new Map<number, { tool: string; context: readonly TraceContextRef[]; outcome: 'ok' | 'error'; durationMs: number; done: boolean }>()

  /** @param maxEntries - hard cap; the oldest rows are dropped first. */
  constructor(private readonly maxEntries: number) {}

  /**
   * Reserve a slot in call-start order.
   * @param tool - tool name as called.
   * @returns a sequence token for {@link complete}.
   */
  begin(tool: string): number {
    this.totalSeen += 1
    const seq = this.nextSeq++
    this.rows.set(seq, { tool: safeText(tool, 160), context: [], outcome: 'ok', durationMs: 0, done: false })
    this.trim()
    return seq
  }

  /** Complete one reserved slot with its outcome, duration and extracted context. */
  complete(seq: number, result: { context: readonly TraceContextRef[]; outcome: 'ok' | 'error'; durationMs: number }): void {
    const row = this.rows.get(seq)
    if (row === undefined) return
    row.context = sanitizeContext(result.context)
    row.outcome = result.outcome === 'error' ? 'error' : 'ok'
    row.durationMs = Number.isFinite(result.durationMs) && result.durationMs > 0 ? Math.round(result.durationMs) : 0
    row.done = true
  }

  /** Current completeness metadata (dropped/pending/coverage over the live rows). */
  completeness(): TraceCompleteness {
    let returned = 0
    let pending = 0
    for (const row of this.rows.values()) {
      if (row.done) returned += 1
      else pending += 1
    }
    const complete = this.dropped === 0 && pending === 0
    const coverage = this.totalSeen === 0 ? 1 : Math.max(0, Math.min(1, Math.round((returned / this.totalSeen) * 10_000) / 10_000))
    return { totalSeen: this.totalSeen, dropped: this.dropped, pending, returned, complete, coverage }
  }

  /** Detach the completed entries in call order with completeness metadata attached. */
  snapshot(): TraceSnapshot {
    const out = new TraceSnapshot()
    for (const row of this.rows.values()) {
      if (!row.done) continue
      out.push({
        tool: redactSecrets(row.tool),
        context: row.context.map(entry => ({
          kind: entry.kind,
          value: redactSecrets(entry.value),
          ...entry.source === undefined ? {} : { source: entry.source },
        })),
        outcome: row.outcome,
        durationMs: row.durationMs,
      })
    }
    defineCompleteness(out, this.completeness())
    return out
  }

  private trim(): void {
    const max = Math.max(1, Math.min(200, Math.floor(this.maxEntries)))
    while (this.rows.size > max) {
      const oldest = this.rows.keys().next().value
      if (oldest === undefined) break
      this.rows.delete(oldest)
      this.dropped += 1
    }
  }
}

function safeText(value: string, max: number): string {
  const trimmed = value.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max)
}

function sanitizeContext(context: readonly TraceContextRef[]): TraceContextRef[] {
  const out: TraceContextRef[] = []
  const seen = new Set<string>()
  for (const entry of context.slice(0, 24)) {
    const kind = safeText(entry.kind, 64)
    const value = safeText(redactSecrets(entry.value), 1000)
    if (kind === '' || value === '') continue
    const source = typeof entry.source === 'string' && entry.source.trim() !== '' ? safeText(redactSecrets(entry.source), 32) : undefined
    const key = `${kind}\u0000${value}\u0000${source ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind, value, ...source === undefined ? {} : { source } })
  }
  return out
}
