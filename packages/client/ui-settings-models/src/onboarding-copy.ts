/** Durable settings namespace for product-wide GUI onboarding facts. */
export const WELCOME_NOTICE_SETTINGS_NAMESPACE = 'ui-settings-general'

/** Field storing the last welcome notice version the user acknowledged. */
export const WELCOME_NOTICE_ACK_FIELD = 'welcomeNoticeVersion'

/**
 * Fork-owned switch for upstream's product-wide preview notice.
 *
 * Enpoi ships as a product, not a preview, so the notice is off unless an
 * operator explicitly turns it back on. Reading an absent field as disabled is
 * deliberate: it keeps the notice hidden after an upstream acknowledgement
 * bump and on an upgrade from a build that never wrote this field, without a
 * machine-specific acknowledgement value to maintain.
 */
export const WELCOME_NOTICE_ENABLED_FIELD = 'welcomeNoticeEnabled'

/**
 * Field storing the system-analysis notice version the operator dismissed.
 * The analysis chip is a one-time advisory: its × records this field so a
 * failed or ignored investigation never re-offers itself on a later load.
 */
export const SYSTEM_ANALYSIS_NOTICE_FIELD = 'systemAnalysisNoticeVersion'

/**
 * Bump only when the analysis notice changes materially. The dismissal is
 * compared for exact equality, like the welcome notice's acknowledgement.
 */
export const SYSTEM_ANALYSIS_NOTICE_VERSION = '2026-12-01.1'

/**
 * Bump only when the notice changes materially and every user should see it
 * again. The acknowledgement is compared for exact equality.
 */
export const WELCOME_NOTICE_VERSION = '2026-09-28.1'

/** Shipped version label the notice prose falls back to without build metadata. */
export const SHIPPED_PRODUCT_VERSION = '0.1'

/**
 * The major/minor label the notice prose states, derived from the build's
 * version metadata instead of baked into translated copy.
 * @param version - the build's `DSH_CLIENT_VERSION`, when present.
 * @returns the label, or the shipped fallback when the build carries none.
 */
export function productVersionLabel(version: string | undefined): string {
  const match = /^(\d+\.\d+)/.exec(version ?? '')
  return match?.[1] ?? SHIPPED_PRODUCT_VERSION
}
