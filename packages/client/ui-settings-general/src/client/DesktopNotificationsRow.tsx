/** General Settings control for desktop notifications over the live preference snapshot. */
import { useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NotificationPreferences } from './notifications.ts'
import type { NotificationSettingsState } from './notification-settings.ts'
import css from './DesktopNotificationsRow.module.css'

/** Injected preference snapshot and writers supplied by the settings owner. */
export interface DesktopNotificationsRowInjected {
  hooks: { notifications: ObservableSnapshot<NotificationSettingsState> }
  setEnabled(enabled: boolean): Promise<void>
  setOption(field: Exclude<keyof NotificationPreferences, 'enabled'>, value: boolean): Promise<void>
}

type OptionField = Exclude<keyof NotificationPreferences, 'enabled'>

const OPTIONS: readonly { field: OptionField; title: 'notifications.includeSubagents.title' | 'notifications.whenFocused.title' | 'notifications.onFailures.title' | 'notifications.contextSummaries.title' | 'notifications.approvals.title' | 'notifications.quota.title'; description: 'notifications.includeSubagents.description' | 'notifications.whenFocused.description' | 'notifications.onFailures.description' | 'notifications.contextSummaries.description' | 'notifications.approvals.description' | 'notifications.quota.description' }[] = [
  { field: 'includeSubagents', title: 'notifications.includeSubagents.title', description: 'notifications.includeSubagents.description' },
  { field: 'notifyWhenFocused', title: 'notifications.whenFocused.title', description: 'notifications.whenFocused.description' },
  { field: 'notifyOnFailures', title: 'notifications.onFailures.title', description: 'notifications.onFailures.description' },
  { field: 'includeContextSummaries', title: 'notifications.contextSummaries.title', description: 'notifications.contextSummaries.description' },
  { field: 'includeApprovals', title: 'notifications.approvals.title', description: 'notifications.approvals.description' },
  { field: 'includeQuota', title: 'notifications.quota.title', description: 'notifications.quota.description' },
]

/**
 * Render the desktop-notification settings block.
 * @param props - injected settings face and localized copy.
 * @returns the General Settings rows.
 */
export function DesktopNotificationsRow({ useNotifications, setEnabled, setOption, t }:
  PropsRuntime<'settings.general.item'> & PropsLocale<'settings'> & InjectFace<DesktopNotificationsRowInjected>) {
  const state = useNotifications(snapshot => snapshot)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const write = (operation: () => Promise<void>): void => {
    setFailed(false)
    setBusy(true)
    void operation().catch(() => { setFailed(true) }).finally(() => { setBusy(false) })
  }
  const blocked = state.permission === 'denied' || state.permission === 'unsupported'
  const hint = state.permission === 'denied'
    ? t('notifications.permission.denied')
    : state.permission === 'unsupported' ? t('notifications.permission.unsupported') : undefined
  return <div className={css.block}>
    <div className={css.row}>
      <div>
        <div className={css.title}>{t('notifications.title')}</div>
        <div className={css.description}>{t('notifications.description')}</div>
        {hint !== undefined && <div className={css.hint} role="status">{hint}</div>}
        {failed && <div className={css.error} role="alert">{t('notifications.saveError')}</div>}
      </div>
      <Switch checked={state.effectiveEnabled} disabled={busy || blocked} label={t('notifications.title')}
        onChange={(next) => { write(() => setEnabled(next)) }} />
    </div>
    {state.effectiveEnabled && <div className={css.options}>
      {OPTIONS.map(option => <div key={option.field} className={css.row}>
        <div>
          <div className={css.optionTitle}>{t(option.title)}</div>
          <div className={css.description}>{t(option.description)}</div>
        </div>
        <Switch checked={state.preferences[option.field]} disabled={busy} label={t(option.title)}
          onChange={(next) => { write(() => setOption(option.field, next)) }} />
      </div>)}
    </div>}
  </div>
}
