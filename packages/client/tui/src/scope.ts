/**
 * Local Agent scope minting for forwarded approval/question waterfalls.
 *
 * The Client Gateway resolves each forwarded waterfall's `agentId` through the
 * registered `agent` Context adapter and dispatches the listener on that
 * Context. This client owns no session object layer, so it mints a tiny tagged
 * child Context per Host session and keeps the durable session id on it; the
 * listener reads the id back with {@link scopeOf} and never guesses which
 * session an ask belongs to.
 * @module @deepseek-ai/dsh-client-tui/scope
 */

import { Context as CordisContext } from '@deepseek-ai/cordis'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

interface ScopeIdentity { readonly sessionId: SessionId }

const identities = new WeakMap<Context, ScopeIdentity>()

function agentScope(): void {}

/**
 * Mint one tagged Agent scope under `ctx`.
 * @param ctx - owning Client Context
 * @param sessionId - durable Host session id the ask belongs to
 * @returns the scoped Context and its fiber
 */
export function createScope(ctx: Context, sessionId: SessionId): { ctx: Context; fiber: Fiber } {
  const fiber = ctx.plugin(agentScope)
  const identity: ScopeIdentity = { sessionId }
  const scoped = fiber.ctx.extend({
    [CordisContext.filter](listenerCtx: Context) {
      const tag = identities.get(listenerCtx)
      return tag === undefined || tag === identity
    },
  })
  identities.set(scoped, identity)
  return { ctx: scoped, fiber }
}

/** Read the durable session id carried by one scoped Context. */
export function scopeIdentityOf(ctx: Context | undefined): ScopeIdentity | undefined {
  return ctx === undefined ? undefined : identities.get(ctx)
}

/** Durable session id for one scoped Context. */
export function scopeOf(ctx: Context): SessionId | undefined {
  return scopeIdentityOf(ctx)?.sessionId
}
