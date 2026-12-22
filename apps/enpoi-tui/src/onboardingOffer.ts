/**
 * Gate for the deferred first-run guide offer. The first-run verdict arrives
 * asynchronously (a Host round trip, a bounded timeout when it is silent), so
 * by the time it lands the user may already be typing, chatting or in another
 * screen. In that case the guide must not open over their work; it is offered
 * non-blockingly (a line naming `/setup`) instead.
 * @module onboardingOffer
 */

/** What the user may already have started while the first-run read was in flight. */
export interface OnboardingOfferActivity {
  /** Text typed into the launchpad or composer draft. */
  readonly typed: boolean
  /** A message was sent (user row present). */
  readonly sent: boolean
  /** A turn is running. */
  readonly working: boolean
  /** A dialog/overlay/picker is open. */
  readonly dialogOpen: boolean
  /** A full-screen surface (settings, sessions, tree, jobs, scenes) is open. */
  readonly screenOpen: boolean
  /** The attached session changed since the first frame (resume/switch). */
  readonly resumed: boolean
  /** There are queued messages waiting. */
  readonly pending: boolean
}

/**
 * Whether the deferred guide offer must yield to the user's work.
 * @param activity - the user activity observed when the verdict arrives.
 * @returns true when the blocking guide must not open (offer it non-blockingly).
 */
export function onboardingOfferBlocked(activity: OnboardingOfferActivity): boolean {
  return activity.typed || activity.sent || activity.working || activity.dialogOpen
    || activity.screenOpen || activity.resumed || activity.pending
}
