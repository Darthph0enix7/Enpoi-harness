/** Non-modal approval requests for remote commands and file writes, driven by pushed events. */
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PendingExecApprovalView } from '@deepseek-ai/dsh-api-stick-access/types'
import type { StickAccessStickFace } from './stick-access-stick-controller.ts'
import { ApprovalOverlay, approvalOverlayLabels, type ApprovalOverlayItem } from './ApprovalOverlay.tsx'

type Props = InjectFace<StickAccessStickFace> & PropsLocale<'stickAccess'>

function toOverlayItem(request: PendingExecApprovalView): ApprovalOverlayItem {
  return {
    askId: request.askId,
    kind: request.kind,
    caller: request.caller,
    ...(request.command === undefined ? {} : { command: request.command }),
    ...(request.path === undefined ? {} : { path: request.path }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    createdAt: request.since,
    reason: request.reason,
  }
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
  if (state.phase === 'absent') return null
  return <ApprovalOverlay
    items={state.approvals.map(toOverlayItem)}
    notice={state.approvalNotice}
    answering={state.answering}
    labels={approvalOverlayLabels(t)}
    onAnswer={answerApproval}
    onDismissNotice={dismissApprovalNotice}
  />
}
