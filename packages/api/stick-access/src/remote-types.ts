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
  /** Whether the approved link and its per-link credential are present now. */
  readonly online: boolean
  /** Bridge-facing call target name for giving an agent a task on this PC. */
  readonly targetName: string
}

/** Owner-side status and relay state. */
export interface StickAccessStatusView {
  readonly relayUrl: string
  readonly relayActive: boolean
  readonly relayReady: boolean
  readonly stickCount: number
  readonly pendingCount: number
  readonly grantCount: number
  readonly enrolmentCount: number
  /** Last enrolment refusal or reuse report, when one happened. */
  readonly lastEnrolError?: string
}

/** Result of registering a stick. The invite is a new credential for the stick. */
export interface RegisterStickResultView {
  readonly stick: StickView
  readonly mode: 'add' | 'ticket'
  readonly invite?: string
}

/** Result of preparing a stick folder. The secret is never returned. */
export interface PrepareStickResultView {
  readonly path: string
  readonly expiresAt: number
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
  | { readonly type: 'target-state'; readonly stickId: string; readonly online: boolean; readonly targetName: string }
  | { readonly type: 'relay-state'; readonly running: boolean }
  | { readonly type: 'enrol-reused'; readonly message: string }
  | { readonly type: 'enrol-refused'; readonly message: string }

/** One pending native-exec approval shown on the stick's page. */
export interface PendingExecApprovalView {
  readonly askId: string
  readonly kind: 'exec' | 'write'
  readonly caller: string
  readonly command?: string
  readonly path?: string
  readonly cwd?: string
  readonly reason: string
  readonly since: number
}

/** Answer one pending native-exec approval from the stick's page. */
export interface StickApprovalAnswerRequest {
  readonly askId: string
  readonly outcome: 'allowed-once' | 'rejected'
}

/** Result of answering a pending native-exec approval. */
export interface StickApprovalAnswerView {
  readonly accepted: boolean
  readonly askId: string
}

/** Stick-side state shown in the stick UI. */
export interface StickAccessStickStateView {
  readonly hasInvite: boolean
  /** True while an `enrol.json` enrolment is present or was used in this run. */
  readonly hasEnrolment?: true
  readonly state: 'disconnected' | 'waiting' | 'approved' | 'refused' | 'revoked'
  readonly code?: string
  readonly reason?: string
  /** Last connection or enrolment error, shown on the stick page. */
  readonly lastError?: string
  /** Relay client state while a connection is attempted. */
  readonly relayState?: string
  /** Enrolment progress from `enrol.json`, when one is present. */
  readonly enrolment?: 'pending' | 'done' | 'failed'
  readonly card: string
  readonly ownerName?: string
  readonly relayUrl?: string
  /** Owner device name while an approved link is connected. */
  readonly connectedDevice?: string
  /** Native-exec mode chosen on the PC; the PC's setting always wins. */
  readonly mode: 'allow' | 'ask' | 'off'
  /** Present when the chosen mode applies now but could not be stored for the next start. */
  readonly modeNotSaved?: true
  /** Number of remote commands currently running on this PC. */
  readonly runningCommands: number
  /** Number of pending native-exec approvals shown on the page. */
  readonly pendingApprovals: number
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
    /** The requested native-exec mode is not allow, ask, or off. */
    'stick-access/invalid-mode': {}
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
    /**
     * Pending native-exec approvals on the stick changed (a request arrived,
     * was answered, or was withdrawn). The payload is the current list.
     * @param event - the pending approvals.
     * @mode emit
     */
    'stick-access/approval-changed'(event: { readonly pending: readonly PendingExecApprovalView[] }): void
  }
}
