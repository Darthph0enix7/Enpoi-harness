/**
 * Supersession helpers (D3 §5). Explicit ids always link; embedding-like
 * similarity stays behind a hook so the deterministic store carries no model
 * dependency until the embeddings lane lands.
 * @module @deepseek-ai/dsh-context-store/supersession
 */

import type { LedgerEntry } from './types.ts'

/** Comparable shape handed to a similarity hook. */
export interface SupersessionSubject {
  /** Candidate entry id. */
  readonly id: string
  /** Ledger family. */
  readonly kind: string
  /** Short subject, when the writer supplied one. */
  readonly subject?: string
  /** Files named by the entry, when any. */
  readonly files: readonly string[]
  /** Search text derived from the entry. */
  readonly text: string
}

/** Embedding-similarity seam; returns 0…1. */
export type SimilarityHook = (left: SupersessionSubject, right: SupersessionSubject) => number

/** Inputs for {@link findSupersessionLinks}. */
export interface SupersessionRequest {
  /** New entry being written. */
  readonly entry: LedgerEntry
  /** Active entries that may be superseded. */
  readonly existing: readonly LedgerEntry[]
  /** Ids the writer named explicitly. */
  readonly explicit?: readonly string[]
  /** Similarity hook; omitted in deterministic-only mode. */
  readonly similarity?: SimilarityHook
  /** Minimum similarity; defaults to 0.85. */
  readonly threshold?: number
}

function filesOf(entry: LedgerEntry): string[] {
  const files = entry.data.files
  return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string') : []
}

function textOf(entry: LedgerEntry): string {
  return [entry.kind, entry.subject ?? '', ...filesOf(entry), JSON.stringify(entry.data)].join('\n')
}

/** Build the comparable shape for one entry. */
export function supersessionSubject(entry: LedgerEntry): SupersessionSubject {
  return {
    id: entry.id,
    kind: entry.kind,
    ...entry.subject === undefined ? {} : { subject: entry.subject },
    files: filesOf(entry),
    text: textOf(entry),
  }
}

function sharesArea(left: LedgerEntry, right: LedgerEntry): boolean {
  if (left.subject !== undefined && right.subject !== undefined) {
    return left.subject.toLowerCase() === right.subject.toLowerCase()
  }
  const leftFiles = new Set(filesOf(left))
  return filesOf(right).some(file => leftFiles.has(file))
}

/**
 * Resolve which existing entries a new entry supersedes.
 * @param request - new entry, candidates, explicit ids and optional hook.
 * @returns ids to write into the new entry's `supersedes`.
 */
export function findSupersessionLinks(request: SupersessionRequest): string[] {
  const linked = new Set<string>(request.explicit ?? [])
  const hook = request.similarity
  if (hook !== undefined) {
    const threshold = request.threshold ?? 0.85
    const candidate = supersessionSubject(request.entry)
    for (const entry of request.existing) {
      if (entry.id === request.entry.id || entry.status !== 'active') continue
      if (entry.kind !== request.entry.kind) continue
      if (!sharesArea(request.entry, entry)) continue
      if (hook(candidate, supersessionSubject(entry)) >= threshold) linked.add(entry.id)
    }
  }
  return [...linked]
}
