/** Non-modal overlay for approvals requested by paired devices. */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PeerApprovalsFace } from './peer-approvals-controller.ts'
import { ApprovalOverlay, approvalOverlayLabels } from './ApprovalOverlay.tsx'

/** Peer approval face plus the stick-overlay presence flag. */
export interface PeerApprovalsOverlayFace extends PeerApprovalsFace {
  readonly hooks: PeerApprovalsFace['hooks'] & { readonly stickOverlayPresent: SnapshotStore<boolean> }
}

type Props = InjectFace<PeerApprovalsOverlayFace> & PropsLocale<'stickAccess'>

/**
 * Show pending peer approvals anywhere in the app. The controller refreshes
 * on the pushed event, on reconnect, and after answering. The overlay stays
 * hidden while the stick overlay is mounted, so only one overlay appears.
 * @param props - peer approval face, stick presence hook, and locale.
 * @returns the floating approval panel, or nothing.
 */
export function PeerApprovalsOverlay({
  t, usePeerApprovals, useStickOverlayPresent, answerPeerApproval, answerPeerApprovalQuestion, dismissPeerApprovalNotice,
}: Props) {
  const stickPresent = useStickOverlayPresent(value => value)
  const state = usePeerApprovals(value => value)
  if (stickPresent) return null
  if (state.phase === 'absent') return null
  return <ApprovalOverlay
    items={state.approvals}
    notice={state.notice}
    answering={state.answering}
    labels={approvalOverlayLabels(t)}
    onAnswer={answerPeerApproval}
    onAnswerQuestion={answerPeerApprovalQuestion}
    onDismissNotice={dismissPeerApprovalNotice}
  />
}
