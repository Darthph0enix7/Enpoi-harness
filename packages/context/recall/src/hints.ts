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
  /** Maximum hints (capped at 3); defaults to 2. */
  readonly hintCount?: number
  /** Total token budget; defaults to 400. */
  readonly hintTokens?: number
  /** Minimum fused score; defaults to 0.03. */
  readonly hintThreshold?: number
  /** Clean one-line gist length in characters; defaults to 200. */
  readonly hintGistChars?: number
  /** Current user message/turn text, used for literal-overlap dedupe. */
  readonly query?: string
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

/**
 * Strip markdown syntax into clean prose for a one-line hint gist.
 * @param text - raw hit text (often markdown/report markdown).
 * @returns markdown-free, whitespace-collapsed text.
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|>\s+)/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Normalize markdown/whitespace for literal dedupe comparisons. */
function normalizeForCompare(text: string): string {
  return stripMarkdown(text).toLowerCase()
}

/** Common words that carry no relevance signal for the lexical hint gate. */
const HINT_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'you', 'your', 'are', 'was', 'were',
  'will', 'can', 'not', 'but', 'then', 'when', 'what', 'why', 'how', 'into', 'about', 'they', 'them',
  'there', 'here', 'just', 'like', 'also', 'very', 'more', 'some', 'any', 'all', 'one', 'two', 'out',
  'now', 'use', 'using', 'get', 'set', 'run', 'file', 'files', 'code', 'line', 'lines', 'make', 'made',
  'need', 'want', 'should', 'would', 'could', 'after', 'before', 'because', 'only', 'does', 'did',
  'yes', 'okay', 'well', 'really', 'thing', 'things', 'stuff', 'maybe', 'actually', 'still',
])

/** Content tokens (length >= 4, not a stopword) used for the relevance gate. */
function contentTokens(text: string): string[] {
  return [...new Set(normalizeForCompare(text).split(/[^a-z0-9_./:-]+/u)
    .filter(token => token.length >= 4 && !HINT_STOPWORDS.has(token)))]
}

/** Whether a hit shares at least one content token with the current query. */
function relevantToQuery(hit: RecallHit, queryTokens: readonly string[]): boolean {
  if (queryTokens.length === 0) return true
  const haystack = normalizeForCompare(`${typeof hit.data?.subject === 'string' ? hit.data.subject : ''} ${hit.text}`)
  return queryTokens.some(token => haystack.includes(token))
}

/**
 * Cut text to a clean one-line gist at a sentence or word boundary.
 * @param text - raw text.
 * @param maxChars - character ceiling (default 200).
 * @returns a clean gist, ellipsized when cut.
 */
export function cleanGist(text: string, maxChars = 200): string {
  const clean = stripMarkdown(text)
  const limit = Math.max(40, maxChars)
  if (clean.length <= limit) return clean
  const slice = clean.slice(0, limit)
  const sentenceEnd = Math.max(
    slice.lastIndexOf('. '), slice.lastIndexOf('? '), slice.lastIndexOf('! '), slice.lastIndexOf('。'),
  )
  if (sentenceEnd >= Math.floor(limit * 0.45)) return slice.slice(0, sentenceEnd + 1)
  const wordEnd = slice.lastIndexOf(' ')
  const cut = wordEnd >= Math.floor(limit * 0.6) ? slice.slice(0, wordEnd) : slice
  return `${cut.trimEnd()}…`
}

/** Whether a hit's text or rendered subject already appears in the request. */
function alreadyVisible(hit: RecallHit, visible: string, query: string): boolean {
  const subject = typeof hit.data?.subject === 'string' ? normalizeForCompare(hit.data.subject) : ''
  if (subject.length > 4 && (visible.includes(subject) || query.includes(subject))) return true
  const text = normalizeForCompare(hit.text)
  if (text.length === 0) return true
  const head = text.slice(0, 120)
  if (head.length > 4 && visible.includes(head)) return true
  if (query.length >= 24 && text.includes(query)) return true
  if (query.length >= 24 && visible.includes(query) && text.includes(query.slice(0, Math.min(query.length, 80)))) return true
  return false
}

/**
 * The model-usable expansion pointer for one hit (`ctx_expand` / `ctx_search`).
 * @param hit - selected recall hit.
 * @returns compact pointer text, or empty when the hit carries no address.
 */
function hintPointer(hit: RecallHit): string {
  const pointer = hit.pointer ?? {}
  if (typeof pointer.ledgerId === 'string' && pointer.ledgerId !== '') {
    return `ledger ${pointer.ledgerId} · ctx_expand ledgerId=${pointer.ledgerId}`
  }
  if (typeof pointer.compartmentId === 'string' && pointer.compartmentId !== '') {
    return `compartment ${pointer.compartmentId} · ctx_expand compartment=${pointer.compartmentId}`
  }
  if (hit.seqFrom !== undefined) {
    const session = hit.sessionId === '' ? '' : ` sessionId=${hit.sessionId}`
    const range = hit.seqTo !== undefined && hit.seqTo !== hit.seqFrom
      ? `${hit.seqFrom}–${hit.seqTo}`
      : String(hit.seqFrom)
    const to = hit.seqTo !== undefined && hit.seqTo !== hit.seqFrom ? ` seqTo=${hit.seqTo}` : ''
    return `seq ${range} · ctx_expand${session} seqFrom=${hit.seqFrom}${to}`
  }
  if (typeof pointer.memoryId === 'string' && pointer.memoryId !== '') {
    return `memory ${pointer.memoryId} · memory_get ids=${JSON.stringify([pointer.memoryId])}`
  }
  return ''
}

/**
 * Select the top non-visible, relevant hits above the threshold within budget.
 * @param result - hybrid search outcome.
 * @param visible - visible request text (lower-cased).
 * @param settings - hint count/tokens/threshold/gist/query.
 * @returns the rendered hint block, or undefined when nothing qualifies.
 */
export function selectHints(result: SearchResult, visible: string, settings: HintSettings = {}): HintBlock | undefined {
  // Cap automatic hints at 5: a larger batch still fits the hint token budget
  // and gives the turn more expansion pointers without a model call.
  const count = Math.min(5, Math.max(0, settings.hintCount ?? 3))
  if (count === 0) return undefined
  const budget = Math.max(16, settings.hintTokens ?? 1_200)
  const threshold = settings.hintThreshold ?? 0.02
  const gistChars = Math.max(60, settings.hintGistChars ?? 300)
  const query = normalizeForCompare(settings.query ?? '')
  const queryTokens = contentTokens(settings.query ?? '')
  const visibleNorm = normalizeForCompare(visible)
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
    const fingerprint = normalizeForCompare(typeof hit.data?.subject === 'string' ? hit.data.subject : hit.text)
      .slice(0, 160)
    if (fingerprint.length === 0 || seen.has(fingerprint) || excludeFingerprints.has(fingerprint)) continue
    if (alreadyVisible(hit, visibleNorm, query)) continue
    // Synthetic conversation summaries/digests are context scaffolding, not a
    // reference worth a hint line.
    if (/^\s*\[(?:Conversation history summary|turn digest)/iu.test(hit.text)) continue
    if (!relevantToQuery(hit, queryTokens)) continue
    const raw = typeof hit.data?.subject === 'string' && hit.data.subject.trim() !== ''
      ? hit.data.subject
      : hit.text
    const gist = cleanGist(raw, gistChars)
    if (gist.length === 0) continue
    const pointer = hintPointer(hit)
    const line = `- ${hit.source} · ${hit.createdAt?.slice(0, 10) ?? 'date unknown'} · ${hit.status}: ${gist}${pointer === '' ? '' : ` [${pointer}]`}`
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
    const raw = typeof hit.data?.subject === 'string' && hit.data.subject.trim() !== ''
      ? hit.data.subject
      : hit.text
    const gist = cleanGist(raw, gistChars)
    const pointer = hintPointer(hit)
    return `- ${hit.source} · ${date} · ${hit.status}: ${gist}${pointer === '' ? '' : ` [${pointer}]`}`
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
