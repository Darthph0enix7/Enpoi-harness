/**
 * Type face of the forwarded-Host-event allowlist: the consumer key projection
 * and the selection seat it fills. The allowlist VALUE lives in
 * `./remote-events.ts`, keeping this module type-only per the package
 * convention; both compiler faces list both files, so the Host forwarding loop
 * and the consumer `ctx.remote.$on` key face read one declaration instead of
 * two copies that could drift.
 *
 * @module @deepseek-ai/dsh-api-remotes/types
 */

import type { API_REMOTE_FORWARDED_EVENTS } from './remote-events.ts'
import type { ConnectionsEvent } from '@deepseek-ai/dsh-connections-contract/types'

/** Type projection of the allowlist; the consumer and the Host read this one. */
export type ApiRemoteForwardedEvent = typeof API_REMOTE_FORWARDED_EVENTS[number]['event']

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteEventSelection extends Record<ApiRemoteForwardedEvent, true> {}
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One pair's sync run advanced. Web and the TUI consume this instead of
     * relying on the slow status poll; a missed event still converges through
     * the poll fallback.
     * @param event - the pair device id and the live run state.
     * @mode emit
     */
    'connections/sync-progress'(event: ConnectionsEvent): void
  }
}
