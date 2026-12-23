/**
 * enpoi-whiteboard — the free-form Markdown board (D3 §6).
 *
 * One board is one plain Markdown text per ROOT session tree, stored in the
 * shared settings namespace `enpoi-orchestration.board`. The agent reads and
 * edits it like a file through two tools:
 *
 * - `board_read()` -> `{ text, version }`
 * - `board_write({ text, baseVersion })` -> full replace
 * - `board_write({ old, new, baseVersion })` -> literal unique-match edit
 *
 * Every write carries `baseVersion`; a mismatch returns a conflict with the
 * current version, so concurrent subagents cannot overwrite each other. Children
 * read the root's board and may write only when `context.board.subagentsWrite`
 * is on (their writes are attributed). The board is injected as an append-only
 * runtime-context contribution (order 140); the runtime-context layer emits a
 * new snapshot only when the text changes.
 *
 * The legacy per-scope entry store (global/project/session) stays readable and
 * is rendered deterministically into the text on first read. The five old
 * entry tools remain registered as thin deprecated aliases for one release and
 * are hidden from the tool-group menu.
 *
 * @module dsh-enpoi-whiteboard
 */
import type { Context, Volatile } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { type SettingsDocumentReader } from 'dsh-enpoi-contracts';
import { type BoardScopeFacts, type ResolvedBoard } from './board.js';
import { migrateLegacyWhiteboard } from './board-text.js';
import { type SessionAuthorityHeader } from './session-authority.js';
/** Cordis plugin name (kept so presets and capability rows stay valid). */
export declare const name = "enpoi-whiteboard";
/** The board's storage namespace is a shared service; tools are the write path. */
export declare const inject: string[];
/** Live-editable board config. */
export interface Config {
    /**
     * Explicit budget override for tests/tools. Omitted in production so the
     * budget scales with the session soft limit through `context.board.*`.
     */
    budgetTokens?: Volatile<number>;
}
export declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
    budgetTokens: Schema<number, number, "plain">;
}>>, Schemastery.ObjectT<NoInfer<{
    budgetTokens: Schema<number, number, "plain">;
}>>, "plain">;
/** Resolved plugin config. */
interface ResolvedConfig {
    budgetTokens?: number;
}
/** Structural session header fields this plugin reads. */
interface HeaderLike extends SessionAuthorityHeader {
    cwd?: string;
}
/** A read result. */
export interface BoardReadValue {
    ok: true;
    /** The whole Markdown board text. */
    text: string;
    /** Current board version (0 when not yet persisted). */
    version: number;
    /** Estimated tokens of the text. */
    tokens: number;
    /** Effective budget in tokens. */
    budget: number;
    /** Whether the current text is over budget (a write must shorten it). */
    overBudget: boolean;
    /** True when the text was rendered from the legacy entry store. */
    migrated: boolean;
    /** Epoch ms of the stored board's last write, when known. */
    updatedAt?: number;
    /** Author of the stored board's last write, when known. */
    author?: string;
}
/** A version-mismatch result. */
export interface BoardConflictValue {
    ok: false;
    reason: 'conflict';
    message: string;
    /** The current board version to retry against. */
    version: number;
    /** The current text size. */
    tokens: number;
    budget: number;
}
/** A refused write (uniqueness, budget, authorization, malformed args). */
export interface BoardRefusalValue {
    ok: false;
    reason: 'refused';
    message: string;
    version?: number;
    tokens?: number;
    budget?: number;
}
/** A successful write. */
export interface BoardWriteValue {
    ok: true;
    op: 'replace' | 'edit' | 'unchanged';
    version: number;
    tokens: number;
    budget: number;
    /** Whether the stored text changed. */
    changed: boolean;
}
/** A successful migration report (used by tests and the W47 report). */
export interface BoardMigrationReport {
    rootSessionId: string;
    text: string;
    chars: number;
    tokens: number;
    counts: ReturnType<typeof migrateLegacyWhiteboard>['counts'];
}
/** The root identity one tool call or assembly resolves. */
interface RootIdentity {
    rootId: string;
    rootCwd: string;
    /** Context-store project id (workspace id, else `session-<rootId>`). */
    projectId: string;
    /** Workspace path, if the project is a registered workspace. */
    projectPath: string | undefined;
    currentId: string;
    currentHeader: HeaderLike;
    isChild: boolean;
    author: string;
}
/** The workspace registry slice the board uses to resolve its project id. */
export interface WorkspaceRegistryLike {
    list?: () => ReadonlyArray<{
        id?: unknown;
        path?: unknown;
    }>;
}
/**
 * Resolve the context-store project identity for one session cwd from a
 * registry slice. Pure so the Oracle/Council derived view can reuse it without
 * a board Context: the context store keys a project by its workspace-registry
 * id and falls back to `session-<id>` for an unregistered directory.
 * @param registry - the workspace registry (or a `list()`-bearing slice).
 * @param cwd - session working directory.
 * @param fallbackSessionId - session id used for the pseudo-project fallback.
 * @returns the project id and matched workspace path when known.
 */
export declare function projectIdentityFor(registry: WorkspaceRegistryLike | undefined, cwd: string | undefined, fallbackSessionId: string): {
    projectId: string;
    projectPath: string | undefined;
};
/** Read the board for one root tree. */
export declare function boardReadValue(ctx: Context, identity: RootIdentity, config?: ResolvedConfig): BoardReadValue;
/**
 * Whether the board tool group is enabled (`toolGroups.groups.board.enabled`,
 * with the legacy `whiteboard` alias read when the board key is absent).
 * Defaults to on; changing it takes effect on the next injection/briefing
 * evaluation without a restart, and the stored board is kept while off.
 */
export declare function boardEnabled(document: Record<string, unknown> | undefined): boolean;
/** Resolve one session id to its root tree and read the board (Remote-facing). */
export declare function boardReadForSession(ctx: Context, sessionId: string): Promise<BoardReadValue>;
/**
 * Read the free-form text board for one session tree. Boards written since W53
 * are keyed by the context-store **project** identity (workspace-registry id,
 * else `session-<rootId>`); pre-W53 boards are keyed by a root session id. Try
 * the project key first, then `session-<session|parent>`, then the legacy plain
 * session keys — the same project-first fallback the Watchtower uses. Used by
 * the Oracle/Council derived view with the legacy entry store as the fallback.
 * Fail-open: a missing/malformed document resolves undefined.
 * @param settings - the `settings` service, if present.
 * @param facts - the reader's session/parent/project facts.
 * @returns the board text and version, or undefined when none is stored.
 */
export declare function resolvedTextBoard(settings: SettingsDocumentReader | undefined, facts?: BoardScopeFacts): {
    text: string;
    version: number;
} | undefined;
/**
 * Read the legacy per-scope board resolved for one reader. Kept as the public
 * compatibility read for the Oracle's derived view; the free-form board uses
 * {@link boardReadValue}. Fail-open: a missing/malformed document resolves
 * empty and never throws.
 * @param settings - the `settings` service, if present.
 * @param facts - the reader's session/project/parent facts.
 * @returns the resolved legacy view.
 */
export declare function resolvedBoard(settings: SettingsDocumentReader | undefined, facts?: BoardScopeFacts): ResolvedBoard;
export type { BoardScopeFacts, ResolvedBoard };
export declare function apply(ctx: Context, config?: Config): void;
