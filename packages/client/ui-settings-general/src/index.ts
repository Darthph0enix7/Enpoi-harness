/** Welcome acknowledgement stored in the plugin configuration. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile, Context } from '@deepseek-ai/cordis'

import z from '@deepseek-ai/schemastery'

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Last acknowledged welcome notice version. */
  welcomeNoticeVersion: Volatile<string | undefined>
  /**
   * Whether the fork presents upstream's preview notice. Absent means off:
   * the notice is hidden by default and survives upstream acknowledgement
   * version bumps.
   */
  welcomeNoticeEnabled: Volatile<boolean | undefined>
  /** Version of the first-run setup flow this installation completed. */
  onboardingCompleted: Volatile<string | undefined>
  /** Slim USB stick profile: keep the stick section, drop operator settings and pairing. */
  stickProfile: Volatile<boolean>
  /** Whether desktop notifications are enabled once browser permission is granted. */
  desktopNotifications: Volatile<boolean>
  /** Whether delegated subagent turns raise desktop notifications too. */
  desktopNotificationsSubagents: Volatile<boolean>
  /** Whether a visible, focused tab on the same session still raises a notification. */
  desktopNotificationsFocused: Volatile<boolean>
  /** Whether failed and stopped turns raise desktop notifications. */
  desktopNotificationsFailures: Volatile<boolean>
  /** Whether Context Keeper/summariser fold outcomes raise desktop notifications. */
  desktopNotificationsContext: Volatile<boolean>
  /** Whether pending approval asks (including background child asks) raise desktop notifications. */
  desktopNotificationsApprovals: Volatile<boolean>
  /** Whether quota-reset parking and automatic resumption raise desktop notifications. */
  desktopNotificationsQuota: Volatile<boolean>
}

/** Live welcome preference. */
export const Config = z.object({
  welcomeNoticeVersion: z.string().volatile(),
  welcomeNoticeEnabled: z.boolean().volatile(),
  onboardingCompleted: z.string().volatile(),
  stickProfile: z.boolean().default(false).volatile(),
  desktopNotifications: z.boolean().default(true).volatile(),
  desktopNotificationsSubagents: z.boolean().default(true).volatile(),
  desktopNotificationsFocused: z.boolean().default(false).volatile(),
  desktopNotificationsFailures: z.boolean().default(true).volatile(),
  desktopNotificationsContext: z.boolean().default(true).volatile(),
  desktopNotificationsApprovals: z.boolean().default(true).volatile(),
  desktopNotificationsQuota: z.boolean().default(true).volatile(),
})

/** The browser consumes the configuration form projection.
 * @param ctx Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
