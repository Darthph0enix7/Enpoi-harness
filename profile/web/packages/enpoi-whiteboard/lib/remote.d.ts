/**
 * The `enpoiWhiteboard` Host Remote namespace: the free-form Markdown board a
 * Web Watchtower or TUI panel renders, built by the same reader as the
 * model-facing `board_read` tool.
 *
 * @module dsh-enpoi-whiteboard/remote
 */
import type { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { BoardReadValue } from './index.js';
/** Read one Session's root-tree board. */
export interface WhiteboardReadRequest {
    readonly sessionId: string;
}
/** Build one board value for a session id. */
export type WhiteboardReadResolver = (sessionId: string) => Promise<BoardReadValue>;
/** Remote owner of `ctx.remote.enpoiWhiteboard`. */
export declare class WhiteboardRemoteService extends TypertRemoteService {
    private readonly reader;
    /**
     * @param ctx - owning Host Context.
     * @param read - the same reader the `board_read` tool uses.
     */
    constructor(ctx: Context, reader: WhiteboardReadResolver);
    /**
     * Read the board for one Session's root tree (children resolve the root).
     * @param request - Session whose board is read.
     * @returns the full board text and version.
     * @throws RemoteError `gateway/bad-request` when no live or stored Session owns the id.
     */
    read(request: WhiteboardReadRequest): Promise<BoardReadValue>;
    private assertSession;
}
/**
 * Mount the `enpoiWhiteboard` Remote namespace once for this plugin instance.
 * @param ctx - owning Host Context.
 * @param read - board reader bound to this plugin instance.
 */
export declare function mountWhiteboardRemote(ctx: Context, read: WhiteboardReadResolver): void;
