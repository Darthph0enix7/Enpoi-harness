/**
 * The `enpoiWhiteboard` Host Remote namespace: the read-only resolved board a
 * Web Watchtower or TUI panel renders, built by the same resolver and budget
 * renderer as the model-facing `whiteboard_read` tool.
 *
 * @module dsh-enpoi-whiteboard/remote
 */
import type { Context } from '@deepseek-ai/cordis';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { BoardScopeFacts } from './board.js';
import type { WhiteboardReadValue } from './index.js';
/** Read one Session's resolved whiteboard. */
export interface WhiteboardReadRequest {
    readonly sessionId: string;
}
/** Build one resolved board value from reader facts and a project cwd. */
export type WhiteboardReadResolver = (facts: BoardScopeFacts, cwd: string) => WhiteboardReadValue;
/** Remote owner of `ctx.remote.enpoiWhiteboard`. */
export declare class WhiteboardRemoteService extends TypertRemoteService {
    private readonly render;
    /**
     * @param ctx - owning Host Context.
     * @param read - the same read renderer the `whiteboard_read` tool uses, bound to the configured budget.
     */
    constructor(ctx: Context, render: WhiteboardReadResolver);
    /**
     * Read the board resolved for one Session: global → project (its cwd) →
     * direct parent → session, with live path diagnostics. Read-only.
     * @param request - Session whose resolved board is read.
     * @returns the full resolved board value.
     * @throws RemoteError `gateway/bad-request` when no live or stored Session owns the id.
     */
    read(request: WhiteboardReadRequest): Promise<WhiteboardReadValue>;
    private headerOf;
}
/**
 * Mount the `enpoiWhiteboard` Remote namespace once for this plugin instance.
 * @param ctx - owning Host Context.
 * @param read - resolved read renderer bound to the configured budget.
 */
export declare function mountWhiteboardRemote(ctx: Context, read: WhiteboardReadResolver): void;
