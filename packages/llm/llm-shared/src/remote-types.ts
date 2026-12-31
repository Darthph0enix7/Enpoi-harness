/**
 * Client-safe views for the shared model Remote namespace and forwarded
 * events. No provider keys, base URLs, or addresses appear here.
 *
 * @module @deepseek-ai/dsh-llm-shared/types
 */

import type { SharedModelInfo } from './protocol.ts'

/** One model permission shown to the owner. */
export interface ModelPermissionView {
  readonly id: string
  readonly grantId: string
  readonly provider: string
  readonly model: string
  readonly dailyTokenLimit?: number | null
  readonly createdAt: number
}

/** One reasoning effort offered by a shareable model. */
export interface OfferableReasoningEffortView {
  readonly id: string
  readonly name: string
}

/** One model the owner device can permit for an approved PC. */
export interface OfferableModelView {
  readonly provider: string
  readonly model: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly reasoning?: boolean
  readonly images?: boolean
  readonly tools?: boolean
  readonly reasoningEfforts?: readonly OfferableReasoningEffortView[]
  readonly defaultReasoningEffort?: string
}

/** Browser input for permitting one model on an approved PC. */
export interface SetModelPermissionRequest {
  readonly grantId: string
  readonly provider: string
  readonly model: string
  readonly dailyTokenLimit?: number | null
}

/** Data-driven default selector shown to the owner. */
export type SharingDefaultSelectorView =
  | { readonly kind: 'none' }
  | { readonly kind: 'family'; readonly family: string }
  | { readonly kind: 'model'; readonly provider: string; readonly model: string }

/** One explicitly shared provider/model pair. */
export interface SharedModelRefView {
  readonly provider: string
  readonly model: string
}

/** One stick with a non-zero wrong-password counter. */
export interface SharingLockedStickView {
  readonly stickId: string
  readonly tries: number
  readonly locked: boolean
}

/** One active sharing lease, without its resume key. */
export interface SharingLeaseView {
  readonly leaseId: string
  readonly stickId: string
  readonly machineId: string | null
  readonly grantId: string
  readonly runId: string
  readonly models: readonly string[]
  readonly taskRunning: boolean
  readonly linkLost: boolean
}

/** Safe owner-side sharing status. Never includes the password hash or a resume key. */
export interface SharingStatusView {
  readonly passwordSet: boolean
  readonly passwordDamaged: boolean
  readonly configDamaged: boolean
  readonly defaultSelector: SharingDefaultSelectorView
  readonly sharedModels: readonly SharedModelRefView[]
  readonly resolvedModels: readonly SharedModelInfo[]
  readonly lockedSticks: readonly SharingLockedStickView[]
  readonly leases: readonly SharingLeaseView[]
}

/** Safe stick-side sharing state shown on the stick page and to the terminal UI. */
export interface SharingStickStateView {
  readonly configured: boolean
  readonly locked: boolean
  readonly triesLeft: number
  readonly active: boolean
  readonly models: readonly SharedModelInfo[]
  readonly endedReason?: string
  readonly hasLink: boolean
  readonly busy: boolean
  readonly lastError?: {
    readonly code: 'wrong-password' | 'locked' | 'not-configured' | 'no-link' | 'failed'
    readonly triesLeft?: number
    readonly locked?: boolean
  }
}

/** Safe owner-side change event forwarded to the browser. */
export interface SharedModelEventView {
  readonly type: 'permissions-changed' | 'sharing-changed'
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The caller is not an authenticated owner. */
    'llm-shared/owner-required': {}
    /** The grant is unknown, expired, or revoked. */
    'llm-shared/grant-not-found': {}
    /** The model is not currently offered by this owner device. */
    'llm-shared/model-not-offerable': {}
    /** The daily token limit is neither absent/null nor a positive safe integer. */
    'llm-shared/invalid-limit': {}
    /** The request is missing a required field. */
    'llm-shared/invalid-request': {}
    /** The model permission file is damaged. */
    'llm-shared/permissions-damaged': {}
    /** The operation failed for another reason. */
    'llm-shared/failed': {}
    /** The sharing password is shorter than 8 characters. */
    'llm-shared/password-too-short': {}
    /** The sharing default selector is invalid. */
    'llm-shared/invalid-selector': {}
    /** The shared-model list is invalid. */
    'llm-shared/invalid-models': {}
    /** The sharing configuration or password file is damaged. */
    'llm-shared/sharing-damaged': {}
    /** The caller is not an authenticated owner on the stick. */
    'llm-shared-stick/owner-required': {}
    /** The stick sharing request is missing a required field. */
    'llm-shared-stick/invalid-request': {}
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Shared model permissions changed.
     * @param event - the change.
     * @mode emit
     */
    'llm-shared/changed'(event: SharedModelEventView): void
  }
}
