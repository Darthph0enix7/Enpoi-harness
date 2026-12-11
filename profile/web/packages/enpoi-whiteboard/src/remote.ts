/**
 * The `enpoiWhiteboard` Host Remote namespace: the free-form Markdown board a
 * Web Watchtower or TUI panel renders, built by the same reader as the
 * model-facing `board_read` tool.
 *
 * @module dsh-enpoi-whiteboard/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId as BrandedSessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { BoardReadValue } from './index.js'

/** Read one Session's root-tree board. */
export interface WhiteboardReadRequest {
  readonly sessionId: string
}

/** Build one board value for a session id. */
export type WhiteboardReadResolver = (sessionId: string) => Promise<BoardReadValue>

/** Remote owner of `ctx.remote.enpoiWhiteboard`. */
export class WhiteboardRemoteService extends TypertRemoteService {
  /**
   * @param ctx - owning Host Context.
   * @param read - the same reader the `board_read` tool uses.
   */
  constructor(ctx: Context, private readonly reader: WhiteboardReadResolver) {
    super(ctx, 'whiteboardRemote', { namespace: 'enpoiWhiteboard' })
  }

  /**
   * Read the board for one Session's root tree (children resolve the root).
   * @param request - Session whose board is read.
   * @returns the full board text and version.
   * @throws RemoteError `gateway/bad-request` when no live or stored Session owns the id.
   */
  @Remote('read')
  async read(request: WhiteboardReadRequest): Promise<BoardReadValue> {
    await this.assertSession(request.sessionId)
    return this.reader(request.sessionId)
  }

  private async assertSession(sessionId: string): Promise<void> {
    const live = this.ctx.get('sessions')?.get(brandString<BrandedSessionId>(sessionId))
    if (live !== undefined) return
    const persistence = this.ctx.get('sessionPersistence') as
      | { stat?: (id: string, options?: { signal?: AbortSignal }) => Promise<{ header: SessionHeader } | undefined> }
      | undefined
    const stored = await persistence?.stat?.(sessionId)
    if (stored === undefined) {
      throw new RemoteError('gateway/bad-request', `session "${sessionId}" is not available`, {})
    }
  }
}

/**
 * Mount the `enpoiWhiteboard` Remote namespace once for this plugin instance.
 * @param ctx - owning Host Context.
 * @param read - board reader bound to this plugin instance.
 */
export function mountWhiteboardRemote(ctx: Context, read: WhiteboardReadResolver): void {
  if (ctx.get('typert') === undefined) return
  ctx.plugin(WhiteboardRemoteService, read)
}
