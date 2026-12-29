/** Non-modal approval requests for remote commands and file writes, driven by pushed events. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PendingExecApprovalView } from '@deepseek-ai/dsh-api-stick-access/types'
import type { StickAccessStickFace } from './stick-access-stick-controller.ts'
import css from './StickAccess.module.css'

/** A card that just appeared or moved cannot be allowed for this long. */
const ALLOW_GUARD_MS = 700

type Props = InjectFace<StickAccessStickFace> & PropsLocale<'stickAccess'>

function ApprovalText({ t, label, text }: {
  t: Props['t']
  label: string
  text: string
}) {
  const ref = useRef<HTMLPreElement>(null)
  const [overflow, setOverflow] = useState(false)
  const lines = text.split('\n').length

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return undefined
    const measure = (): void => { setOverflow(element.scrollHeight > element.clientHeight + 1) }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => { window.removeEventListener('resize', measure) }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [text])

  return <div className={css.approvalTextBlock}>
    <div className={css.approvalTextHead}>
      <span className={css.fieldLabel}>{label}</span>
      <span className={css.modelMeta}>{t('stickApprovalLines', { lines: String(lines) })}</span>
    </div>
    <pre ref={ref} className={css.approvalText} tabIndex={0} aria-label={label}>{text}</pre>
    {overflow && <span className={css.approvalScrollHint}>{t('stickApprovalScrollHint', { lines: String(lines) })}</span>}
  </div>
}

function ApprovalCard({ t, request, answering, guarded, answerApproval }: {
  t: Props['t']
  request: PendingExecApprovalView
  answering: string | null
  guarded: boolean
  answerApproval: (askId: string, outcome: 'allowed-once' | 'rejected') => void
}) {
  const busy = answering === request.askId
  const kind = request.kind === 'exec' ? t('stickApprovalKindExec') : t('stickApprovalKindWrite')
  const text = request.command ?? request.path ?? ''
  const textLabel = request.kind === 'exec' ? t('stickApprovalCommand') : t('stickApprovalPath')
  return <article className={css.approvalCard} aria-label={`${kind}: ${request.caller}`}>
    <div className={css.approvalCardHead}>
      <span className={css.approvalKind}>{kind}</span>
      <span className={css.approvalCaller}>{t('stickApprovalFrom', { caller: request.caller })}</span>
    </div>
    <ApprovalText t={t} label={textLabel} text={text} />
    {request.cwd !== undefined && <div className={css.approvalField}>
      <span className={css.fieldLabel}>{t('stickApprovalFolder')}</span>
      <span className={css.approvalFolder}>{request.cwd}</span>
    </div>}
    {request.reason !== '' && !(text !== '' && request.reason.includes(text)) && <div className={css.approvalField}>
      <span className={css.fieldLabel}>{t('stickApprovalReason')}</span>
      <span className={css.approvalReason}>{request.reason}</span>
    </div>}
    <div className={css.actions}>
      <Button variant="ghost" size="sm" disabled={busy}
        onClick={() => { answerApproval(request.askId, 'rejected') }}>{t('stickApprovalRefuse')}</Button>
      <Button variant="outline" size="sm" disabled={busy || guarded}
        onClick={() => { answerApproval(request.askId, 'allowed-once') }}>{t('stickApprovalAllowOnce')}</Button>
    </div>
  </article>
}

/**
 * Show pending remote-command approvals anywhere in the app. The list is
 * driven by the pushed event; the controller loads it once on start and after
 * a reconnect. Nothing here is modal or auto-focused.
 * @param props - stick controller face and locale.
 * @returns the floating approval panel, or nothing.
 */
export function StickAccessApprovalOverlay({ t, useStickAccessStick, answerApproval, dismissApprovalNotice }: Props) {
  const state = useStickAccessStick(value => value)
  // When a request appears or disappears, another card can slide under the
  // pointer just before a click, so Allow waits until the list has settled.
  const order = state.approvals.map(request => request.askId).join('\n')
  const [settledOrder, setSettledOrder] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => { setSettledOrder(order) }, ALLOW_GUARD_MS)
    return () => { clearTimeout(timer) }
  }, [order])
  if (state.phase === 'absent') return null
  if (state.approvals.length === 0 && state.approvalNotice === null) return null
  const notice = state.approvalNotice
  // Rendered on the body: inside the overlay layer, Settings and other windows would cover it.
  return createPortal(<aside className={css.approvalOverlay} aria-label={t('stickApprovalsTitle')}>
    <header className={css.approvalHeader}>
      <h3 className={css.approvalTitle}>{t('stickApprovalsTitle')}</h3>
      {state.approvals.length > 0 && <span className={css.approvalCount}>
        {t('stickApprovalsCount', { count: String(state.approvals.length) })}
      </span>}
    </header>
    {notice !== null && <p className={css.approvalNotice} role="status">
      <span className={css.noticeText}>{notice.kind === 'already-settled'
        ? t('stickApprovalAlreadySettled')
        : t('stickApprovalFailed', { error: notice.detail ?? '' })}</span>
      <Button variant="ghost" size="sm" onClick={dismissApprovalNotice}>{t('close')}</Button>
    </p>}
    {state.approvals.length > 0 && <div className={css.approvalList}>
      {state.approvals.map(request => <ApprovalCard
        key={request.askId}
        t={t}
        request={request}
        answering={state.answering}
        guarded={settledOrder !== order}
        answerApproval={answerApproval}
      />)}
    </div>}
  </aside>, document.body)
}
