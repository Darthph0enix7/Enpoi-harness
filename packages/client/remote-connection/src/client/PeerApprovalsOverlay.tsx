/** Non-modal overlay for approvals requested by paired devices. */
import { useEffect } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PeerApprovalsFace } from './peer-approvals-controller.ts'
import { ApprovalOverlay, approvalOverlayLabels } from './ApprovalOverlay.tsx'

/** Peer approval face plus the stick-overlay presence flag. */
export interface PeerApprovalsOverlayFace extends PeerApprovalsFace {
  readonly hooks: PeerApprovalsFace['hooks'] & {
    readonly stickOverlayPresent: SnapshotStore<boolean>
    readonly currentSessionId: SnapshotStore<string | undefined>
  }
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
  t, usePeerApprovals, useStickOverlayPresent, useCurrentSessionId,
  loadPeerApprovals, answerPeerApproval, answerPeerApprovalQuestion, dismissPeerApprovalNotice,
}: Props) {
  const stickPresent = useStickOverlayPresent(value => value)
  const currentSessionId = useCurrentSessionId(value => value)
  const state = usePeerApprovals(value => value)
  // Slow fallback refresh while the app is open, so a card raised on another
  // owner device appears without a push channel. The Host stops its own
  // remote watch when no client has listed recently.
  useEffect(() => {
    const timer = setInterval(() => { loadPeerApprovals() }, 30_000)
    return () => { clearInterval(timer) }
  }, [loadPeerApprovals])
  if (stickPresent) return null
  if (state.phase === 'absent') return null
  // The open chat already renders its own prompt for a local ask; hide the
  // duplicate card. Cards for other chats or devices stay visible.
  const visible = state.approvals.filter(item =>
    !(item.source === 'local' && item.sessionId !== undefined && item.sessionId === currentSessionId))
  return <ApprovalOverlay
    items={visible}
    notice={state.notice}
    answering={state.answering}
    labels={approvalOverlayLabels(t)}
    onAnswer={answerPeerApproval}
    onAnswerQuestion={answerPeerApprovalQuestion}
    onDismissNotice={dismissPeerApprovalNotice}
  />
}
