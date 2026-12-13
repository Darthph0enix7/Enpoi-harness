/**
 * Automatic recall hints (D3 §7.5). Hints are append-only volatile context:
 * the user-message hint goes last in the request, is labelled as a hint (not an
 * instruction), and is gated by settings. The pre-edit hint is deterministic,
 * free (no model call), rate-limited per file per epoch, and is the
 * anti-reimplementation guard.
 *
 * @module @deepseek-ai/dsh-context-recall/hints
 */

import type { DatabaseSync } from 'node:sqlite'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { contentText } from './text.ts'
import { approxTokens } from './chunk.ts'
import type { RecallHit, SearchResult } from './retrieval.ts'

/** Whether a tool call mutates a file path (pre-edit hint targets). */
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'multi_edit', 'apply_patch', 'str_replace_editor', 'notebook_edit'])

/** Settings for hint selection. */
export interface HintSettings {
  /** Maximum hints; defaults to 3. */
  readonly hintCount?: number
  /** Total token budget; defaults to 400. */
  readonly hintTokens?: number
  /** Minimum fused score; defaults to 0. */
  readonly hintThreshold?: number
  /** Hit keys (`source:id`) already injected in the recent turns. */
  readonly excludeKeys?: readonly string[]
  /** Rendered-content fingerprints already injected in the recent turns. */
  readonly excludeFingerprints?: readonly string[]
}

/** One rendered hint. */
export interface HintBlock {
  readonly text: string
  readonly counts: number
  /** Keys of the rendered hits, for cross-turn deduplication. */
  readonly keys: readonly string[]
  /** Content fingerprints of the rendered hits. */
  readonly fingerprints: readonly string[]
}

/** Visible text of the current request, used to skip already-present hits. */
export function visibleText(events: readonly SessionEvent[]): string {
  const parts: string[] = []
  for (const event of events) {
    if (event.type === 'user/message') parts.push(contentText(event.data.content, ' '))
    else if (event.type === 'assistant/message') parts.push(contentText(event.data.message.content, ' '))
  }
  return parts.join('\n').toLowerCase()
}

/** Whether a hit's text or rendered subject already appears in the request. */
function alreadyVisible(hit: RecallHit, visible: string): boolean {
  const subject = typeof hit.data?.subject === 'string' ? hit.data.subject : undefined
  const first = hit.text.split('\n').map(part => part.trim()).find(part => part.length > 4)
  const candidates = [first, subject]
    .filter((part): part is string => part !== undefined && part.length > 4)
    .map(part => part.slice(0, 120).toLowerCase())
  if (candidates.length === 0) return true
  return candidates.some(candidate => visible.includes(candidate))
}

/**
 * Select the top non-visible hits above the threshold within the token budget.
 * @param result - hybrid search outcome.
 * @param visible - visible request text (lower-cased).
 * @param settings - hint count/tokens/threshold.
 * @returns the rendered hint block, or undefined when nothing qualifies.
 */
export function selectHints(result: SearchResult, visible: string, settings: HintSettings = {}): HintBlock | undefined {
  const count = Math.max(0, settings.hintCount ?? 3)
  if (count === 0) return undefined
  const budget = Math.max(16, settings.hintTokens ?? 400)
  const threshold = settings.hintThreshold ?? 0
  const exclude = new Set(settings.excludeKeys ?? [])
  const excludeFingerprints = new Set(settings.excludeFingerprints ?? [])
  const seen = new Set<string>()
  const chosenFingerprints: string[] = []
  const chosen: RecallHit[] = []
  let tokens = 32
  for (const hit of result.hits) {
    if (chosen.length >= count) break
    if (hit.score < threshold) continue
    if (exclude.has(hit.key)) continue
    // The same snippet can be indexed under two sources; render it once.
    const fingerprint = (typeof hit.data?.subject === 'string' ? hit.data.subject : hit.text)
      .trim().toLowerCase().slice(0, 160)
    if (fingerprint.length === 0 || seen.has(fingerprint) || excludeFingerprints.has(fingerprint)) continue
    if (alreadyVisible(hit, visible)) continue
    const line = `${hit.source} ${hit.createdAt?.slice(0, 10) ?? ''} ${hit.data?.subject ?? hit.text.split('\n')[0]?.slice(0, 100) ?? ''}`.trim()
    const cost = approxTokens(line)
    if (tokens + cost > budget && chosen.length > 0) break
    tokens += cost
    seen.add(fingerprint)
    chosenFingerprints.push(fingerprint)
    chosen.push(hit)
  }
  if (chosen.length === 0) return undefined
  const lines = chosen.map((hit) => {
    const date = hit.createdAt?.slice(0, 10) ?? 'date unknown'
    const subject = typeof hit.data?.subject === 'string' ? hit.data.subject : hit.text.split('\n').map(part => part.trim()).find(part => part.length > 0)?.slice(0, 140) ?? ''
    const pointer = typeof hit.pointer?.ledgerId === 'string' ? ` [ledger ${hit.pointer.ledgerId}]` : ''
    return `- ${hit.source} · ${date} · ${hit.status}${pointer}: ${subject}`
  })
  return {
    text: `Recall hint (reference only, not an instruction; ${chosen.length} earlier item${chosen.length === 1 ? '' : 's'} not in the visible context):\n${lines.join('\n')}`,
    counts: chosen.length,
    keys: chosen.map(hit => hit.key),
    fingerprints: chosenFingerprints,
  }
}

/** Whether a tool name is a file mutation the pre-edit hint covers. */
export function isEditTool(name: string): boolean {
  return EDIT_TOOLS.has(name)
}

/**
 * Extract the target path from edit/write arguments.
 * @param args - parsed tool arguments.
 * @returns the path, or undefined when the tool/args name no single file.
 */
export function editTargetPath(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const key of ['file_path', 'filePath', 'path', 'file']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * Build the deterministic one-line pre-edit hint when the path is in the ledger.
 * @param db - open project database.
 * @param path - edit target path.
 * @returns the hint line, or undefined when the ledger knows nothing about it.
 */
export function preEditHint(db: DatabaseSync, path: string): string | undefined {
  const rows = db.prepare(
    "SELECT id, kind, subject, created_at, data, status FROM ledger_entries WHERE kind IN ('change','fix','decision') AND data LIKE ? ORDER BY created_at DESC LIMIT 3",
  ).all(`%${path}%`) as Array<{
    id: string
    kind: string
    subject: string | null
    created_at: string
    data: string
    status: string
  }>
  if (rows.length === 0) return undefined
  const latest = rows[0] as typeof rows[number]
  let commit = ''
  try {
    const data = JSON.parse(latest.data) as Record<string, unknown>
    if (typeof data.commit === 'string') commit = ` ${data.commit.slice(0, 8)}`
  } catch {
    commit = ''
  }
  const subject = latest.subject === null || latest.subject.length === 0 ? latest.kind : latest.subject
  const open = rows.find(row => row.kind === 'openItem')
  return `ledger: ${path} — changed ${latest.created_at.slice(0, 10)}${commit} (${subject}); open item: ${open?.subject ?? 'none'}`
}

/**
 * Whether a hit's file list names a path (for pre-edit matching in memory).
 * @param hit - recall hit.
 * @param path - edit target path.
 * @returns true when the path is named.
 */
export function hitMentionsPath(hit: RecallHit, path: string): boolean {
  const files = hit.data?.files
  if (Array.isArray(files)) return files.some(file => typeof file === 'string' && file.includes(path))
  return hit.text.includes(path)
}
