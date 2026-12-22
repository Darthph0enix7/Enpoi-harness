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
import type { BoardScopeFacts, WhiteboardStore } from './board.js';
/** One root tree's stored free-form board. */
export interface BoardRecord {
    /** Board version: 1 at first write, +1 per successful write. */
    version: number;
    /** The whole Markdown text. */
    text: string;
    /** Epoch ms of the last write. */
    updatedAt: number;
    /** Who wrote the last version (`root:<id>` or `subagent:<id>`). */
    author?: string;
}
/** The normalized text-board store under `enpoi-orchestration.board`. */
export interface BoardStore {
    /** Store version: 0 when never written, +1 per successful write. */
    version: number;
    /** Boards keyed by root session id. */
    boards: Record<string, BoardRecord>;
}
/** Per-session budget knobs (`context.board.*`). */
export interface BoardBudgetSettings {
    /** Board tokens as a fraction of the session soft limit (default 0.05). */
    ratio: number;
    /** Floor in tokens (default 2000). */
    min: number;
    /** Ceiling in tokens (default 12000). */
    max: number;
    /** Soft-limit fraction used when the token meter cannot answer (default 0.6). */
    softRatio: number;
    /** Explicit soft limit override in tokens, when the engine resolver is absent. */
    softTokens?: number;
    /** Whether a delegated child may write the root board (default false). */
    subagentsWrite: boolean;
}
/** Runtime-context position: after the keeper's state checkpoint (130). */
export declare const BOARD_CONTEXT_ORDER = 140;
/** Runtime-context contribution name. */
export declare const BOARD_CONTEXT_NAME = "board";
/** Header line of the injected project-briefing block. */
export declare const BOARD_HEADER = "### Project briefing board";
/** Default board fraction of the session soft limit. */
export declare const DEFAULT_BOARD_RATIO = 0.05;
/** Default board token floor. */
export declare const DEFAULT_BOARD_MIN_TOKENS = 2000;
/** Default board token ceiling. */
export declare const DEFAULT_BOARD_MAX_TOKENS = 12000;
/** Default soft-limit fraction when only the model window is known. */
export declare const DEFAULT_SOFT_RATIO = 0.6;
/** Conservative fallback when no soft limit is known: 100k × 0.6. */
export declare const FALLBACK_SOFT_LIMIT = 100000;
/** Conservative chars-per-token estimate for text-board budgets. */
export declare const CHARS_PER_TOKEN = 4;
/** The empty board store. */
export declare function emptyBoardStore(): BoardStore;
/** Coerce one stored board, or `undefined` when there is no usable text field. */
export declare function normalizeBoardRecord(raw: unknown): BoardRecord | undefined;
/** Coerce the `enpoi-orchestration.board` value into a well-formed store. */
export declare function normalizeBoardStore(raw: unknown): BoardStore;
/** The stored board for one root session, if it has been written. */
export declare function readBoardRecord(store: BoardStore, rootSessionId: string): BoardRecord | undefined;
/** Copy-on-write placement of one root tree's board. */
export declare function writeBoardRecord(store: BoardStore, rootSessionId: string, text: string, author: string | undefined, now: number, baseVersion?: number): BoardStore;
/** Character count counted in code points (multibyte-safe). */
export declare function boardChars(text: string): number;
/** Conservative token estimate (4 chars/token, ceiling-rounded). */
export declare function estimateTokens(text: string): number;
/**
 * The live Context System settings object in one orchestration document.
 * Settings → Context writes `parameters.context.*`; the legacy top-level
 * `context` key is still read as a fallback when `parameters.context` is
 * absent (older documents/tests). Unknown shapes fall through to undefined.
 * @param document - the live `enpoi-orchestration` document.
 * @returns the effective context settings record, if any.
 */
export declare function orchestrationContextOf(document: Record<string, unknown> | undefined): Record<string, unknown> | undefined;
/**
 * Read `parameters.context.board.*` (legacy `context.board.*` fallback) from
 * the orchestration document, applying shipped defaults. Every knob is data;
 * an invalid value falls back to its default.
 * @param document - the live `enpoi-orchestration` document, if readable.
 * @returns the normalized budget/authoring settings.
 */
export declare function boardBudgetSettings(document: Record<string, unknown> | undefined): BoardBudgetSettings;
/**
 * Resolve the board token budget: `clamp(soft * ratio, min, max)`.
 * @param softLimit - the session's soft context limit in tokens, when known.
 * @param settings - normalized `context.board.*` settings.
 * @returns whole tokens, never below 0.
 */
export declare function resolveBoardBudgetTokens(softLimit: number | undefined, settings: BoardBudgetSettings): number;
/**
 * Render the injected runtime-context block. The version is carried so a write
 * that changes the text is visible; the caller only emits on change.
 * @param text - the stored/migrated board text.
 * @param version - the stored version (0 for a not-yet-persisted migration).
 * @returns the block, or `''` for an empty board.
 */
export declare function renderBoardInjection(text: string, version: number): string;
/** Result of one literal edit. */
export type BoardEditResult = {
    ok: true;
    text: string;
} | {
    ok: false;
    reason: 'not-found' | 'not-unique' | 'empty-old';
    message: string;
};
/**
 * Apply one literal edit with the file-edit tool's semantics: the old text must
 * occur exactly once. Non-overlapping matches are counted.
 * @param text - the current board text.
 * @param oldText - the literal text to replace.
 * @param newText - the replacement (may be empty).
 * @returns the next text, or a bounded refusal.
 */
export declare function applyBoardEdit(text: string, oldText: string, newText: string): BoardEditResult;
/** Counts reported by the lossless migration. */
export interface LegacyMigrationCounts {
    /** Every stored entry considered. */
    entries: number;
    /** Entries rendered into the text. */
    rendered: number;
    /** Entries whose text is absent from the rendered output (must be 0). */
    losses: number;
    /** Entries grouped under `## Project notes` (global + project). */
    projectNotes: number;
    /** Entries grouped under `## Session notes`. */
    sessionNotes: number;
}
/** Result of rendering a legacy whiteboard store into one text board. */
export interface LegacyMigrationResult {
    /** The deterministic Markdown text (empty when no entries apply). */
    text: string;
    /** Character count of `text`. */
    chars: number;
    /** Token estimate of `text`. */
    tokens: number;
    /** Entry counts and loss check. */
    counts: LegacyMigrationCounts;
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
export declare function migrateLegacyWhiteboard(store: WhiteboardStore, facts: BoardScopeFacts): LegacyMigrationResult;
