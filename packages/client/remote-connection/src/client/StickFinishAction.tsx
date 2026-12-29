/** Small sidebar-foot action to finish the stick without opening settings. */
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { StickAccessStickFace } from './stick-access-stick-controller.ts'
import css from './StickAccess.module.css'

type Props = PropsRuntime<'sidebar.footer.action'> & InjectFace<StickAccessStickFace> & PropsLocale<'stickAccess'>

/**
 * Render the small finish action in the sidebar foot. It is registered only
 * when the stick-side service exists, so the normal harness never shows it.
 * @param props - slot geometry, controller face, and locale.
 * @returns the action button, or null when the stick is absent or finished.
 */
export function StickFinishAction(props: Props) {
  const { t, useStickAccessStick, finish, wide } = props
  const state = useStickAccessStick(value => value)
  if (state.phase === 'absent' || state.finished) return null
  return <button type="button" className={css.footerAction} disabled={state.finishing}
    title={t('stickFinish')} aria-label={t('stickFinish')}
    onClick={() => { finish() }}>
    <span aria-hidden>{wide ? t('stickFinishShort') : '⏏'}</span>
  </button>
}
