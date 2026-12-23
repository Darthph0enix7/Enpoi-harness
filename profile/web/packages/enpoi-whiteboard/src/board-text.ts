/**
 * enpoi-whiteboard — the free-form Markdown board (D3 §6).
 *
 * One board is one plain Markdown text per ROOT session tree. It has no entry
 * schema: the agent writes whatever helps (a plan, a checklist, notes). The
 * legacy per-scope entry store from {@link ./board} is still read, but only to
 * render a deterministic lossless migration into the text on first read.
 *
 * Storage lives beside the legacy document in the shared settings namespace:
 * `enpoi-orchestration.board = { version, boards: { <rootSessionId>:
 * { version, text, updatedAt, author? } } }`. Writes are fenced by the
 * per-board `version` (compare-and-swap) and by the settings revision.
 *
 * @module dsh-enpoi-whiteboard/board-text
 */

import type { BoardScopeFacts, WhiteboardEntry, WhiteboardStore } from './board'

/** One root tree's stored free-form board. */
export interface BoardRecord {
  /** Board version: 1 at first write, +1 per successful write. */
  version: number
  /** The whole Markdown text. */
  text: string
  /** Epoch ms of the last write. */
  updatedAt: number
  /** Who wrote the last version (`root:<id>` or `subagent:<id>`). */
  author?: string
}

/** The normalized text-board store under `enpoi-orchestration.board`. */
export interface BoardStore {
  /** Store version: 0 when never written, +1 per successful write. */
  version: number
  /** Boards keyed by root session id. */
  boards: Record<string, BoardRecord>
}

/** Per-session budget knobs (`context.board.*`). */
export interface BoardBudgetSettings {
  /** Board tokens as a fraction of the session soft limit (default 0.05). */
  ratio: number
  /** Floor in tokens (default 2000). */
  min: number
  /** Ceiling in tokens (default 12000). */
  max: number
  /** Soft-limit fraction used when the token meter cannot answer (default 0.6). */
  softRatio: number
  /** Explicit soft limit override in tokens, when the engine resolver is absent. */
  softTokens?: number
  /** Whether a delegated child may write the root board (default false). */
  subagentsWrite: boolean
}

/** Runtime-context position: after the keeper's state checkpoint (130). */
export const BOARD_CONTEXT_ORDER = 140

/** Runtime-context contribution name. */
export const BOARD_CONTEXT_NAME = 'board'

/** Header line of the injected project-briefing block. */
export const BOARD_HEADER = '### Project briefing board'

/** Default board fraction of the session soft limit. */
export const DEFAULT_BOARD_RATIO = 0.05
/** Default board token floor. */
export const DEFAULT_BOARD_MIN_TOKENS = 2000
/** Default board token ceiling. */
export const DEFAULT_BOARD_MAX_TOKENS = 12_000
/** Default soft-limit fraction when only the model window is known. */
export const DEFAULT_SOFT_RATIO = 0.6
/** Conservative fallback when no soft limit is known: 100k × 0.6. */
export const FALLBACK_SOFT_LIMIT = 100_000
/** Conservative chars-per-token estimate for text-board budgets. */
export const CHARS_PER_TOKEN = 4

/** The empty board store. */
export function emptyBoardStore(): BoardStore {
  return { version: 0, boards: Object.create(null) as Record<string, BoardRecord> }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteVersion(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

/** Coerce one stored board, or `undefined` when there is no usable text field. */
export function normalizeBoardRecord(raw: unknown): BoardRecord | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.text !== 'string') return undefined
  const record: BoardRecord = {
    version: finiteVersion(raw.version),
    text: raw.text,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  }
  if (typeof raw.author === 'string' && raw.author.length > 0) record.author = raw.author
  return record
}

/** Coerce the `enpoi-orchestration.board` value into a well-formed store. */
export function normalizeBoardStore(raw: unknown): BoardStore {
  const store = emptyBoardStore()
  if (!isRecord(raw)) return store
  store.version = finiteVersion(raw.version)
  if (!isRecord(raw.boards)) return store
  for (const key of Object.keys(raw.boards)) {
    if (key.length === 0) continue
    const record = normalizeBoardRecord(raw.boards[key])
    if (record !== undefined) store.boards[key] = record
  }
  return store
}

/** The stored board for one root session, if it has been written. */
export function readBoardRecord(store: BoardStore, rootSessionId: string): BoardRecord | undefined {
  return Object.hasOwn(store.boards, rootSessionId) ? store.boards[rootSessionId] : undefined
}

/** Copy-on-write placement of one root tree's board. */
export function writeBoardRecord(
  store: BoardStore,
  rootSessionId: string,
  text: string,
  author: string | undefined,
  now: number,
  baseVersion?: number,
): BoardStore {
  const current = readBoardRecord(store, rootSessionId)
  const record: BoardRecord = {
    // `baseVersion` carries a migrated pre-project root board's version, so a
    // read-then-write across the migration neither resets nor skips a version.
    version: (baseVersion ?? current?.version ?? 0) + 1,
    text,
    updatedAt: now,
    ...(author === undefined ? {} : { author }),
  }
  return {
    version: store.version + 1,
    boards: { ...store.boards, [rootSessionId]: record },
  }
}

/** Character count counted in code points (multibyte-safe). */
export function boardChars(text: string): number {
  return Array.from(text).length
}

/** Conservative token estimate (4 chars/token, ceiling-rounded). */
export function estimateTokens(text: string): number {
  return Math.ceil(boardChars(text) / CHARS_PER_TOKEN)
}

/**
 * The live Context System settings object in one orchestration document.
 * Settings → Context writes `parameters.context.*`; the legacy top-level
 * `context` key is still read as a fallback when `parameters.context` is
 * absent (older documents/tests). Unknown shapes fall through to undefined.
 * @param document - the live `enpoi-orchestration` document.
 * @returns the effective context settings record, if any.
 */
export function orchestrationContextOf(document: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const parameters = isRecord(document?.parameters) ? document.parameters : undefined
  if (isRecord(parameters?.context)) return parameters.context
  return isRecord(document?.context) ? document.context : undefined
}

/**
 * Read `parameters.context.board.*` (legacy `context.board.*` fallback) from
 * the orchestration document, applying shipped defaults. Every knob is data;
 * an invalid value falls back to its default.
 * @param document - the live `enpoi-orchestration` document, if readable.
 * @returns the normalized budget/authoring settings.
 */
export function boardBudgetSettings(document: Record<string, unknown> | undefined): BoardBudgetSettings {
  const context = orchestrationContextOf(document)
  const board = isRecord(context?.board) ? context.board : undefined
  const budget = isRecord(context?.budget) ? context.budget : undefined
  const number = (value: unknown, fallback: number, floor: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= floor ? value : fallback
  const softTokens = number(board?.softTokens, Number.NaN, 1)
  return {
    ratio: number(board?.ratio, DEFAULT_BOARD_RATIO, 0),
    min: number(board?.min, DEFAULT_BOARD_MIN_TOKENS, 0),
    max: number(board?.max, DEFAULT_BOARD_MAX_TOKENS, 0),
    softRatio: number(budget?.softRatio, DEFAULT_SOFT_RATIO, 0),
    ...(Number.isFinite(softTokens) ? { softTokens } : {}),
    subagentsWrite: board?.subagentsWrite === true,
  }
}

/**
 * Resolve the board token budget: `clamp(soft * ratio, min, max)`.
 * @param softLimit - the session's soft context limit in tokens, when known.
 * @param settings - normalized `context.board.*` settings.
 * @returns whole tokens, never below 0.
 */
export function resolveBoardBudgetTokens(softLimit: number | undefined, settings: BoardBudgetSettings): number {
  const soft = typeof softLimit === 'number' && Number.isFinite(softLimit) && softLimit > 0
    ? softLimit
    : FALLBACK_SOFT_LIMIT * settings.softRatio
  const scaled = Math.floor(soft * settings.ratio)
  const floor = Math.max(0, Math.floor(Math.min(settings.min, settings.max)))
  const ceiling = Math.max(floor, Math.floor(Math.max(settings.min, settings.max)))
  return Math.min(ceiling, Math.max(floor, scaled))
}

/**
 * Render the injected runtime-context block. The version is carried so a write
 * that changes the text is visible; the caller only emits on change.
 * @param text - the stored/migrated board text.
 * @param version - the stored version (0 for a not-yet-persisted migration).
 * @returns the block, or `''` for an empty board.
 */
export function renderBoardInjection(text: string, version: number): string {
  if (text.trim().length === 0) return ''
  return `${BOARD_HEADER} (v${version})\n${text}`
}

/** Result of one literal edit. */
export type BoardEditResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'not-found' | 'not-unique' | 'empty-old'; message: string }

/**
 * Apply one literal edit with the file-edit tool's semantics: the old text must
 * occur exactly once. Non-overlapping matches are counted.
 * @param text - the current board text.
 * @param oldText - the literal text to replace.
 * @param newText - the replacement (may be empty).
 * @returns the next text, or a bounded refusal.
 */
export function applyBoardEdit(text: string, oldText: string, newText: string): BoardEditResult {
  if (oldText.length === 0) return { ok: false, reason: 'empty-old', message: 'old must be a non-empty string' }
  const matches = text.split(oldText).length - 1
  if (matches === 0) return { ok: false, reason: 'not-found', message: 'old text was not found in the board' }
  if (matches > 1) return { ok: false, reason: 'not-unique', message: `old text matches ${matches} times; make it unique` }
  const at = text.indexOf(oldText)
  return { ok: true, text: `${text.slice(0, at)}${newText}${text.slice(at + oldText.length)}` }
}

/** One legacy layer contributing entries to the migration. */
interface LegacyLayer {
  scope: 'global' | 'project' | 'session'
  entries: readonly WhiteboardEntry[]
}

/** Counts reported by the lossless migration. */
export interface LegacyMigrationCounts {
  /** Every stored entry considered. */
  entries: number
  /** Entries rendered into the text. */
  rendered: number
  /** Entries whose text is absent from the rendered output (must be 0). */
  losses: number
  /** Entries grouped under `## Project notes` (global + project). */
  projectNotes: number
  /** Entries grouped under `## Session notes`. */
  sessionNotes: number
}

/** Result of rendering a legacy whiteboard store into one text board. */
export interface LegacyMigrationResult {
  /** The deterministic Markdown text (empty when no entries apply). */
  text: string
  /** Character count of `text`. */
  chars: number
  /** Token estimate of `text`. */
  tokens: number
  /** Entry counts and loss check. */
  counts: LegacyMigrationCounts
}

/** The legacy boards that contribute to one root tree, in resolution order. */
function legacyLayers(store: WhiteboardStore, facts: BoardScopeFacts): LegacyLayer[] {
  const layers: LegacyLayer[] = [{ scope: 'global', entries: store.docs.global?.entries ?? [] }]
  // The legacy store keyed project boards by cwd; the new project board uses
  // the workspace (context-store) id. Read both so a one-time migration is
  // lossless whichever key the old write used.
  const projectKeys = [facts.projectId, facts.projectPath]
    .filter((key): key is string => typeof key === 'string' && key.length > 0)
  const seenProject = new Set<string>()
  for (const key of projectKeys) {
    if (seenProject.has(key)) continue
    seenProject.add(key)
    layers.push({ scope: 'project', entries: store.docs.projects[key]?.entries ?? [] })
  }
  if (facts.parentSessionId !== undefined && facts.parentSessionId !== facts.sessionId) {
    layers.push({ scope: 'session', entries: store.docs.sessions[facts.parentSessionId]?.entries ?? [] })
  }
  if (facts.sessionId !== undefined) {
    layers.push({ scope: 'session', entries: store.docs.sessions[facts.sessionId]?.entries ?? [] })
  }
  return layers.filter(layer => layer.entries.length > 0)
}

/** Render one legacy entry, preserving its text, kind, scope, and pin marker. */
function legacyLine(scope: LegacyLayer['scope'], entry: WhiteboardEntry): string {
  const pin = entry.pinned ? '📌 ' : ''
  return `- ${pin}[${scope}:${entry.kind}] ${entry.text}`
}

/**
 * Render the legacy per-scope boards into one deterministic Markdown text.
 * Global and project entries land under `## Project notes` with a comment
 * flagging them for later ledger import; session entries land under
 * `## Session notes`. Every stored entry is rendered exactly once (no id
 * deduplication), so the migration is lossless by construction; the result
 * reports a loss count of 0 when every entry text appears in the output.
 * @param store - the normalized legacy whiteboard store.
 * @param facts - the root tree's scope facts.
 * @returns the text plus counts and sizes for the migration report.
 */
export function migrateLegacyWhiteboard(store: WhiteboardStore, facts: BoardScopeFacts): LegacyMigrationResult {
  const layers = legacyLayers(store, facts)
  const projectEntries: Array<{ scope: LegacyLayer['scope']; entry: WhiteboardEntry }> = []
  const sessionEntries: Array<{ scope: LegacyLayer['scope']; entry: WhiteboardEntry }> = []
  for (const layer of layers) {
    const target = layer.scope === 'session' ? sessionEntries : projectEntries
    for (const entry of layer.entries) target.push({ scope: layer.scope, entry })
  }
  // Pinned facts lead every group, so an operator's durable briefing survives
  // a truncating read first. Sorting is stable for equal pin states.
  projectEntries.sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned))
  sessionEntries.sort((a, b) => Number(b.entry.pinned) - Number(a.entry.pinned))
  const parts: string[] = ['# Board']
  if (projectEntries.length > 0) {
    parts.push('<!-- migration: project/global entries below are flagged for later ledger import -->')
    parts.push('## Project notes')
    parts.push('')
    parts.push(...projectEntries.map(({ scope, entry }) => legacyLine(scope, entry)))
  }
  if (sessionEntries.length > 0) {
    if (projectEntries.length > 0) parts.push('')
    parts.push('## Session notes')
    parts.push('')
    parts.push(...sessionEntries.map(({ scope, entry }) => legacyLine(scope, entry)))
  }
  const text = parts.length === 1 ? '' : `${parts.join('\n')}\n`
  const all = [...projectEntries, ...sessionEntries]
  let losses = 0
  for (const { entry } of all) {
    if (!text.includes(entry.text)) losses += 1
  }
  return {
    text,
    chars: boardChars(text),
    tokens: estimateTokens(text),
    counts: {
      entries: all.length,
      rendered: all.length - losses,
      losses,
      projectNotes: projectEntries.length,
      sessionNotes: sessionEntries.length,
    },
  }
}
