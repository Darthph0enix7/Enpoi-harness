/**
 * Client-safe views for the shared model Remote namespace and forwarded
 * events. No provider keys, base URLs, or addresses appear here.
 *
 * @module @deepseek-ai/dsh-llm-shared/types
 */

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

/** Safe owner-side change event forwarded to the browser. */
export interface SharedModelEventView {
  readonly type: 'permissions-changed'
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
