/**
 * Test shim for the compaction log-stream invariant after the runtime
 * invariants system was removed upstream.
 *
 * `@deepseek-ai/dsh-compaction/invariant` now exports only the pure
 * `validateCompactionEvents` replay. These specs still need the live, pre-commit
 * behaviour: an invalid append must reject before it enters the log, and a
 * session seeded from an invalid history must reject at mount. Both are
 * reproduced here by replaying the whole stream (existing events plus the
 * candidate) from the `internal/dispatch` pre-commit hook.
 * @module dsh-compaction/tests/compaction-invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { validateCompactionEvents } from '@deepseek-ai/dsh-compaction/invariant'

/**
 * Install the compaction stream checks over the session store, throwing on a
 * history that is already invalid and on any candidate append that would be.
 * @param ctx - context carrying the Session store.
 */
export function mountCompactionInvariant(ctx: Context): void {
  const fail = (message: string): never => {
    throw new Error(message)
  }
  const validate = (events: readonly SessionEvent[]): void => {
    validateCompactionEvents(events, ctx.sessions.messageProjections, fail)
  }

  // The observed window is per Session and mirrors what a listener would have
  // seen: the seeded log plus every validated dispatch, including a bare
  // Session's manually emitted events that never reach its own log.
  const observed = new WeakMap<Session, SessionEvent[]>()
  const observe = (session: Session): SessionEvent[] => {
    const existing = observed.get(session)
    if (existing !== undefined) return existing
    const seeded = [...session.snapshotEvents()]
    observed.set(session, seeded)
    return seeded
  }
  for (const session of ctx.sessions.list()) validate(observe(session))
  ctx.on('session/created', (session: Session) => {
    validate(observe(session))
  }, { global: true })
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    // `internal/dispatch` fires before the candidate enters the log.
    const events = [...observe(session), event]
    validate(events)
    observe(session).push(event)
  }, { global: true })
}
