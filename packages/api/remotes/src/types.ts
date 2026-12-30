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
import type { PendingExecApprovalView, StickAccessEventView } from '@deepseek-ai/dsh-api-stick-access/types'
import type { SharedModelEventView } from '@deepseek-ai/dsh-llm-shared/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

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
    /**
     * USB stick access changed. The payload is a safe view without signatures.
     * @param event - the change.
     * @mode emit
     */
    'stick-access/changed'(event: StickAccessEventView): void
    /**
     * Pending native-exec approvals on the stick changed. The payload is the
     * current list of safe approval views.
     * @param event - the pending approvals.
     * @mode emit
     */
    'stick-access/approval-changed'(event: { readonly pending: readonly PendingExecApprovalView[] }): void
    /**
     * Shared model permissions changed. The payload carries no provider keys or addresses.
     * @param event - the change.
     * @mode emit
     */
    'llm-shared/changed'(event: SharedModelEventView): void
    /**
     * A peer's agent settled an ask on one Session. The receiving browser uses
     * it for the '<device> agent chose <choice>' toast; the waterfall itself
     * still carries the authoritative outcome.
     * @param payload - Session, ask, answering device, and the chosen label.
     * @mode emit
     */
    'peer/answer'(payload: {
      readonly sessionId: SessionId
      readonly askId: string
      readonly device: string
      readonly choice: string
    }): void
    /**
     * Pending peer approvals on this Host changed. The payload is the current
     * count; the Web overlay refreshes the list through `peerApprovals/list`.
     * @param event - the pending count.
     * @mode emit
     */
    'peer-approvals/changed'(event: { readonly pending: number }): void
  }
}
