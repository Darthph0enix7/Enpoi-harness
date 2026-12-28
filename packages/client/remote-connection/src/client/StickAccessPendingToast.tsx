/** Non-blocking notice for a waiting USB stick request, driven by pushed events. */
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { StickAccessFace } from './stick-access-controller.ts'

type Props = PropsRuntime<'shell.overlay'> & InjectFace<StickAccessFace> & PropsLocale<'stickAccess'>

/**
 * Show the first waiting request outside Settings. The section carries the
 * complete list; this notice never polls.
 * @param props - controller face and locale.
 * @returns the current toast, or nothing.
 */
export function StickAccessPendingToast({ t, useStickAccess, approve, refuse, dismissNotice }: Props) {
  const state = useStickAccess(value => value)
  if (state.pageVisible) return null
  if (state.notice !== null && (state.notice.kind === 'stale' || state.notice.kind === 'failed')) {
    const text = state.notice.kind === 'stale'
      ? t('toastStale')
      : t('actionFailed', { error: state.notice.detail ?? '' })
    return <Toast key={`notice-${state.notice.kind}`} text={text} holdMs={120_000} onDone={dismissNotice} />
  }
  const request = state.pending[0]
  if (request === undefined) return null
  return <Toast
    key={request.linkId}
    text={t('toastPending', {
      name: request.stickName, pc: request.pcName, system: request.system, user: request.user, code: request.code,
    })}
    holdMs={120_000}
    actions={[
      { label: t('toastApprove'), onClick: () => { approve(request.stickId, request.linkId) } },
      { prefix: ' · ', label: t('toastRefuse'), onClick: () => { refuse(request.stickId, request.linkId) } },
    ]}
    onDone={() => {}}
  />
}
