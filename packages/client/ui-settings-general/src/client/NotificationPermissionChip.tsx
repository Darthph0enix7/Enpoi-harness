/** Non-blocking shell chip offering the desktop-notification permission prompt. */
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NotificationPermissionPromptState } from './notification-permission-prompt.ts'
import css from './NotificationPermissionChip.module.css'

/** Prompt snapshot and actions supplied by the settings owner. */
export interface NotificationPermissionChipInjected {
  hooks: { prompt: ObservableSnapshot<NotificationPermissionPromptState> }
  allow(): void
  dismiss(): void
}

/**
 * Render the dismissible permission chip while notifications are enabled and
 * browser permission is still undecided.
 * @param props - prompt snapshot, actions, and localized copy.
 * @returns the chip, or nothing when hidden.
 */
export function NotificationPermissionChip({ usePrompt, allow, dismiss, t }:
  PropsRuntime<'shell.overlay'> & PropsLocale<'settings'> & InjectFace<NotificationPermissionChipInjected>) {
  const state = usePrompt(snapshot => snapshot)
  if (!state.visible) return null
  return <div className={css.chip} role="status">
    <span className={css.text}>{t('notifications.prompt.title')}</span>
    <Button variant="primary" size="sm" className={css.allow} onClick={allow}>
      {t('notifications.prompt.allow')}
    </Button>
    <button type="button" className={css.dismiss} data-notification-permission-dismiss=""
      aria-label={t('notifications.prompt.dismiss')} onClick={dismiss}>×</button>
  </div>
}
