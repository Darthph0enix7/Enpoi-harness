/**
 * Local (owner UI) share toggle for the peer session-sharing flag.
 *
 * `peer.share` is the peer-authenticated path a remote device uses; this small
 * service is the same store's owner-facing surface for the Session row menu.
 * It rides its own Typert namespace (`peerShare`) so a paired peer's bearer can
 * never flip this host's shared set, and the web client reaches it through the
 * ordinary owner Remote connection.
 *
 * @module @deepseek-ai/dsh-api-peer/share-service
 */

import { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PeerSessionShareStore } from './share-store.ts'
import type { PeerShareListValue, PeerShareSetRequest, PeerShareSetValue } from './types.ts'

/**
 * Owner-facing share toggle shared with the peer host's `peer.share` path.
 * @typert service peerShareService
 */
export class PeerShareService extends TypertRemoteService {
  /**
   * @param ctx - owning Host context.
   * @param store - the peer host's durable share store.
   */
  constructor(ctx: Context, private readonly store: PeerSessionShareStore) {
    super(ctx, 'peerShareService', { namespace: 'peerShare' })
  }

  /**
   * Mark or unmark one Session as shared with paired devices.
   * @param request - target Session and desired flag.
   * @returns the applied share state.
   */
  @Remote('set')
  async set(request: PeerShareSetRequest): Promise<PeerShareSetValue> {
    const raw: unknown = request
    if (raw === null || typeof raw !== 'object') {
      throw new RemoteError('gateway/bad-request', 'peerShare.set requires an object', {})
    }
    const record = raw as Record<string, unknown>
    if (typeof record.sessionId !== 'string' || record.sessionId === '') {
      throw new RemoteError('gateway/bad-request', 'peerShare.set requires a sessionId', {})
    }
    if (typeof record.shared !== 'boolean') {
      throw new RemoteError('gateway/bad-request', 'peerShare.set requires a boolean shared flag', {})
    }
    const sessionId = brandString<SessionId>(record.sessionId)
    const shared = await this.store.set(sessionId, record.shared)
    return { sessionId, shared }
  }

  /**
   * List the Sessions this host currently shares.
   * @returns shared Session ids.
   */
  @Remote('list')
  list(): PeerShareListValue {
    return { sessions: [...this.store.all()] }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner-local session share toggle (namespace `peerShare`). */
    peerShareService: PeerShareService
  }
}
