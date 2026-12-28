/**
 * Client-safe views for the USB stick access Remote namespaces and forwarded
 * events. No private keys, used tickets, or signed grants appear here.
 *
 * @module @deepseek-ai/dsh-api-stick-access/types
 */

/** One registered stick, without keys. */
export interface StickView {
  readonly deviceId: string
  readonly name: string
  readonly fingerprint: string
  readonly addedAt: number
}

/** One pending access request shown to the owner. */
export interface PendingRequestView {
  readonly stickId: string
  readonly stickName: string
  readonly pcName: string
  readonly system: string
  readonly user: string
  readonly machineId: string | null
  readonly machineIdError?: string
  readonly softwareVersion: string
  readonly code: string
  readonly requestedAt: number
  readonly linkId: string
}

/** One approved PC, without the signature. */
export interface GrantView {
  readonly grantId: string
  readonly stickId: string
  readonly stickName: string
  /** What the PC reported about itself when it asked; absent for approvals stored without it. */
  readonly pcName?: string
  readonly system?: string
  readonly user?: string
  readonly machineId: string | null
  readonly ownerDeviceId: string
  readonly scope: 'access'
  readonly devices: readonly string[]
  readonly models: readonly string[]
  readonly issuedAt: number
  readonly expiresAt: number | null
}

/** Owner-side status and relay state. */
export interface StickAccessStatusView {
  readonly relayUrl: string
  readonly relayActive: boolean
  readonly relayReady: boolean
  readonly stickCount: number
  readonly pendingCount: number
  readonly grantCount: number
}

/** Result of registering a stick. The invite is a new credential for the stick. */
export interface RegisterStickResultView {
  readonly stick: StickView
  readonly mode: 'add' | 'ticket'
  readonly invite?: string
}

/** Safe owner-side change event forwarded to the browser. */
export type StickAccessEventView =
  | { readonly type: 'stick-registered'; readonly stick: StickView }
  | { readonly type: 'stick-blocked'; readonly stickId: string }
  | { readonly type: 'request'; readonly request: PendingRequestView }
  | { readonly type: 'request-ended'; readonly stickId: string }
  | { readonly type: 'approved'; readonly grant: GrantView }
  | { readonly type: 'refused'; readonly stickId: string }
  | { readonly type: 'revoked'; readonly grant: GrantView; readonly reason: 'revoked' | 'expired' | 'blocked' | 'pair-removed' }
  | { readonly type: 'grant-expired'; readonly grant: GrantView }
  | { readonly type: 'relay-state'; readonly running: boolean }

/** Stick-side state shown in the stick UI. */
export interface StickAccessStickStateView {
  readonly hasInvite: boolean
  readonly state: 'disconnected' | 'waiting' | 'approved' | 'refused' | 'revoked'
  readonly code?: string
  readonly reason?: string
  readonly card: string
  readonly ownerName?: string
  readonly relayUrl?: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The caller is not an authenticated owner. */
    'stick-access/owner-required': {}
    /** The displayed request was replaced or ended. */
    'stick-access/stale-request': {}
    /** The relay address is not a ws:// loopback or wss:// URL. */
    'stick-access/invalid-relay-url': {}
    /** The pasted invite is malformed. */
    'stick-access/invalid-invite': {}
    /** The operation failed for another reason. */
    'stick-access/failed': {}
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * USB stick access changed: a stick was registered or blocked, a request
     * arrived or ended, or a grant was approved, refused, revoked, or expired.
     * The payload is a safe view without signatures.
     * @param event - the change.
     * @mode emit
     */
    'stick-access/changed'(event: StickAccessEventView): void
  }
}
