/**
 * The `enpoiWhiteboard` Host Remote namespace: the read-only resolved board a
 * Web Watchtower or TUI panel renders, built by the same resolver and budget
 * renderer as the model-facing `whiteboard_read` tool.
 *
 * @module dsh-enpoi-whiteboard/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId as BrandedSessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { BoardScopeFacts } from './board.js'
import type { WhiteboardReadValue } from './index.js'

/** Read one Session's resolved whiteboard. */
export interface WhiteboardReadRequest {
  readonly sessionId: string
}

/** Build one resolved board value from reader facts and a project cwd. */
export type WhiteboardReadResolver = (facts: BoardScopeFacts, cwd: string) => WhiteboardReadValue

/** Remote owner of `ctx.remote.enpoiWhiteboard`. */
export class WhiteboardRemoteService extends TypertRemoteService {
  /**
   * @param ctx - owning Host Context.
   * @param read - the same read renderer the `whiteboard_read` tool uses, bound to the configured budget.
   */
  constructor(ctx: Context, private readonly render: WhiteboardReadResolver) {
    super(ctx, 'whiteboardRemote', { namespace: 'enpoiWhiteboard' })
  }

  /**
   * Read the board resolved for one Session: global → project (its cwd) →
   * direct parent → session, with live path diagnostics. Read-only.
   * @param request - Session whose resolved board is read.
   * @returns the full resolved board value.
   * @throws RemoteError `gateway/bad-request` when no live or stored Session owns the id.
   */
  @Remote('read')
  async read(request: WhiteboardReadRequest): Promise<WhiteboardReadValue> {
    const header = await this.headerOf(request.sessionId)
    const facts: BoardScopeFacts = {
      sessionId: request.sessionId,
      ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
      ...(header.cwd === undefined ? {} : { projectId: header.cwd }),
    }
    return this.render(facts, header.cwd ?? process.cwd())
  }

  private async headerOf(sessionId: string): Promise<SessionHeader> {
    const live = this.ctx.get('sessions')?.get(brandString<BrandedSessionId>(sessionId))
    if (live !== undefined) return live.header
    const persistence = this.ctx.get('sessionPersistence') as
      | { stat?: (id: string, options?: { signal?: AbortSignal }) => Promise<{ header: SessionHeader } | undefined> }
      | undefined
    const stored = await persistence?.stat?.(sessionId)
    if (stored === undefined) {
      throw new RemoteError('gateway/bad-request', `session "${sessionId}" is not available`, {})
    }
    return stored.header
  }
}

/**
 * Mount the `enpoiWhiteboard` Remote namespace once for this plugin instance.
 * @param ctx - owning Host Context.
 * @param read - resolved read renderer bound to the configured budget.
 */
export function mountWhiteboardRemote(ctx: Context, read: WhiteboardReadResolver): void {
  if (ctx.get('typert') === undefined) return
  ctx.plugin(WhiteboardRemoteService, read)
}
