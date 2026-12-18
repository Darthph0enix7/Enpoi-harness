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
 * @module dsh-enpoi-jarvis/trace
 */
import type { ContextRef } from './context-extract.ts'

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

/** One ordered tool-call trace row (provisional job.result.trace member). */
export interface JobTraceEntry {
  readonly tool: string
  readonly context: readonly ContextRef[]
  readonly outcome: 'ok' | 'error'
  readonly durationMs: number
}

/** Bounded trace accumulator for one job (stable in start order). */
export class TraceRecorder {
  private nextSeq = 0
  private readonly rows = new Map<number, { tool: string; context: readonly ContextRef[]; outcome: 'ok' | 'error'; durationMs: number; done: boolean }>()

  /** @param maxEntries - hard cap; the oldest rows are dropped first. */
  constructor(private readonly maxEntries: number) {}

  /**
   * Reserve a slot in call-start order.
   * @param tool - tool name as called.
   * @returns a sequence token for {@link complete}.
   */
  begin(tool: string): number {
    const seq = this.nextSeq++
    this.rows.set(seq, { tool: safeText(tool, 160), context: [], outcome: 'ok', durationMs: 0, done: false })
    this.trim()
    return seq
  }

  /** Complete one reserved slot with its outcome, duration and extracted context. */
  complete(seq: number, result: { context: readonly ContextRef[]; outcome: 'ok' | 'error'; durationMs: number }): void {
    const row = this.rows.get(seq)
    if (row === undefined) return
    row.context = sanitizeContext(result.context)
    row.outcome = result.outcome === 'error' ? 'error' : 'ok'
    row.durationMs = Number.isFinite(result.durationMs) && result.durationMs > 0 ? Math.round(result.durationMs) : 0
    row.done = true
  }

  /** Detach the completed entries in call order. */
  snapshot(): JobTraceEntry[] {
    const out: JobTraceEntry[] = []
    for (const row of this.rows.values()) {
      if (!row.done) continue
      out.push({
        tool: redactSecrets(row.tool),
        context: row.context.map(entry => ({ kind: entry.kind, value: redactSecrets(entry.value) })),
        outcome: row.outcome,
        durationMs: row.durationMs,
      })
    }
    return out
  }

  private trim(): void {
    const max = Math.max(1, Math.min(200, Math.floor(this.maxEntries)))
    while (this.rows.size > max) {
      const oldest = this.rows.keys().next().value
      if (oldest === undefined) break
      this.rows.delete(oldest)
    }
  }
}

function safeText(value: string, max: number): string {
  const trimmed = value.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max)
}

function sanitizeContext(context: readonly ContextRef[]): ContextRef[] {
  const out: ContextRef[] = []
  const seen = new Set<string>()
  for (const entry of context.slice(0, 24)) {
    const kind = safeText(entry.kind, 64)
    const value = safeText(redactSecrets(entry.value), 1000)
    if (kind === '' || value === '') continue
    const key = `${kind}\u0000${value}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind, value })
  }
  return out
}
