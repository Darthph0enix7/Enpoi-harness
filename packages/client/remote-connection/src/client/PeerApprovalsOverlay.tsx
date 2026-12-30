/** Non-modal overlay for approvals requested by paired devices. */
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PeerApprovalsFace } from './peer-approvals-controller.ts'
import { ApprovalOverlay, approvalOverlayLabels } from './ApprovalOverlay.tsx'

type Props = InjectFace<PeerApprovalsFace> & PropsLocale<'stickAccess'>

/**
 * Show pending peer approvals anywhere in the app. The controller refreshes
 * on the pushed event, on reconnect, and after answering.
 * @param props - peer approval face and locale.
 * @returns the floating approval panel, or nothing.
 */
export function PeerApprovalsOverlay({ t, usePeerApprovals, answerPeerApproval, dismissPeerApprovalNotice }: Props) {
  const state = usePeerApprovals(value => value)
  if (state.phase === 'absent') return null
  return <ApprovalOverlay
    items={state.approvals}
    notice={state.notice}
    answering={state.answering}
    labels={approvalOverlayLabels(t)}
    onAnswer={answerPeerApproval}
    onDismissNotice={dismissPeerApprovalNotice}
  />
}
