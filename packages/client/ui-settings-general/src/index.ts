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
}

/** Live welcome preference. */
export const Config = z.object({
  welcomeNoticeVersion: z.string().volatile(),
  welcomeNoticeEnabled: z.boolean().volatile(),
  onboardingCompleted: z.string().volatile(),
})

/** The browser consumes the configuration form projection.
 * @param ctx Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
