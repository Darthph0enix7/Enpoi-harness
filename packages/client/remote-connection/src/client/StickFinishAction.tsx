/** Small sidebar-foot action to finish the stick without opening settings. */
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { StickAccessStickFace } from './stick-access-stick-controller.ts'
import css from './StickAccess.module.css'

type Props = PropsRuntime<'sidebar.footer.action'> & InjectFace<StickAccessStickFace> & PropsLocale<'stickAccess'>

/**
 * Render the small finish action in the sidebar foot. It is registered only
 * when the stick-side service exists, so the normal harness never shows it.
 * When the host reports running work, the busy question appears here so the
 * person does not have to open Settings to confirm.
 * @param props - slot geometry, controller face, and locale.
 * @returns the action button, the busy confirmation, or null when absent or finished.
 */
export function StickFinishAction(props: Props) {
  const { t, useStickAccessStick, finish, cancelFinish, wide } = props
  const state = useStickAccessStick(value => value)
  if (state.phase === 'absent' || state.finished) return null
  if (state.finishBusy) {
    return <div className={css.finishConfirm} role="alertdialog" aria-label={t('stickFinishConfirm')}>
      <p className={css.confirmText}>{t('stickFinishConfirm')}</p>
      <div className={css.confirmActions}>
        <Button variant="primary" size="sm" disabled={state.finishing}
          onClick={() => { finish({ confirmed: true }) }}>{t('stickFinishConfirmAction')}</Button>
        <Button variant="ghost" size="sm" disabled={state.finishing}
          onClick={cancelFinish}>{t('cancel')}</Button>
      </div>
    </div>
  }
  if (state.finishPending) {
    return <div className={css.finishConfirm} role="status">
      <p className={css.confirmText}>{t('stickFinishStillRunning')}</p>
    </div>
  }
  if (state.finishError !== undefined) {
    return <div className={css.finishConfirm} role="alertdialog" aria-label={t('stickFinishTitle')}>
      <p className={css.confirmText}>{t('stickFinishFailed', { error: state.finishError })}</p>
      <div className={css.confirmActions}>
        <Button variant="primary" size="sm" onClick={() => { finish() }}>{t('stickFinishRetry')}</Button>
        <Button variant="ghost" size="sm" onClick={() => { finish({ force: true }) }}>{t('stickFinishEndAnyway')}</Button>
        <Button variant="ghost" size="sm" onClick={cancelFinish}>{t('cancel')}</Button>
      </div>
    </div>
  }
  return <button type="button" className={css.footerAction} disabled={state.finishing}
    title={t('stickFinish')} aria-label={t('stickFinish')}
    onClick={() => { finish() }}>
    <span aria-hidden>{wide ? t('stickFinishShort') : '⏏'}</span>
  </button>
}
