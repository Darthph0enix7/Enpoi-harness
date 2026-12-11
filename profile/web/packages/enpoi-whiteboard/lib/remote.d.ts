/**
 * The `enpoiWhiteboard` Host Remote namespace: the free-form Markdown board a
 * Web Watchtower or TUI panel renders, built by the same reader as the
 * model-facing `board_read` tool.
 *
 * @module dsh-enpoi-whiteboard/remote
 */
import type { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { BoardConflictValue, BoardReadValue, BoardRefusalValue, BoardWriteValue } from './index.js';
/** Read one Session's root-tree board. */
export interface WhiteboardReadRequest {
    readonly sessionId: string;
}
/** Build one board value for a session id. */
export type WhiteboardReadResolver = (sessionId: string) => Promise<BoardReadValue>;
/** Write one board for a session id through the host board path. */
export interface WhiteboardWriteRequest {
    readonly sessionId: string;
    readonly text: string;
    readonly baseVersion: number;
}
/** Result of a host board write (success, conflict, or refusal). */
export type WhiteboardWriteResult = BoardWriteValue | BoardConflictValue | BoardRefusalValue;
/** Commit one board write for a session id. */
export type WhiteboardWriteResolver = (request: WhiteboardWriteRequest) => Promise<WhiteboardWriteResult>;
/** Remote owner of `ctx.remote.enpoiWhiteboard`. */
export declare class WhiteboardRemoteService extends TypertRemoteService {
    /**
     * @param ctx - owning Host Context.
     * @param options - the same reader/writer the board tools use.
     */
    private readonly reader;
    private readonly writer;
    constructor(ctx: Context, options: {
        read: WhiteboardReadResolver;
        write: WhiteboardWriteResolver;
    });
    /**
     * Read the board for one Session's root tree (children resolve the root).
     * @param request - Session whose board is read.
     * @returns the full board text and version.
     * @throws RemoteError `gateway/bad-request` when no live or stored Session owns the id.
     */
    read(request: WhiteboardReadRequest): Promise<BoardReadValue>;
    /**
     * Write the root tree's board through the same commit path as `board_write`:
     * version CAS, token-budget enforcement and a `context/board` history event.
     * @param request - session id, full text and the version the editor loaded.
     * @returns the tool-shaped write result.
     * @throws RemoteError `gateway/bad-request` when the session is unavailable.
     */
    write(request: WhiteboardWriteRequest): Promise<WhiteboardWriteResult>;
    private assertSession;
}
/**
 * Mount the `enpoiWhiteboard` Remote namespace once for this plugin instance.
 * @param ctx - owning Host Context.
 * @param read - board reader bound to this plugin instance.
 */
export declare function mountWhiteboardRemote(ctx: Context, read: WhiteboardReadResolver, write: WhiteboardWriteResolver): void;
