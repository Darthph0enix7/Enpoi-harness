/**
 * Non-modal peer approval panel for the terminal UI.
 *
 * It sits in the bottom chrome above the composer, never takes the keyboard,
 * and never replaces the prompt. The user answers with the global shortcuts
 * (shown in the panel) or by clicking the two action rows; the Host's shared
 * waterfall makes first answer win and withdraws every other card. Allow is
 * guarded for 700 ms after the displayed card changes, and keys and clicks
 * always target the card that was displayed.
 */
import React from 'react'
import { Box, ScrollBox, Text, useTerminalSize } from '../ui.js'
import { t } from '../i18n.js'
import { effectiveComboDisplay } from '../utils/keymap.js'
import wrapText from '../ink/wrap-text.js'
import {
  PEER_APPROVAL_ALLOW_GUARD_MS,
  peerApprovalsStore,
  peerApprovalsView,
  type PeerApprovalItem,
} from '../adapter/peer-approvals.js'

const PREVIEW_ROWS = 6
/** Card padding (2 + 2) plus the text block's left padding (2). */
const PANEL_CHROME_CELLS = 6

function PeerApprovalCard({ item, answering, guarded, expanded, allowKey, rejectKey, expandKey, onToggleExpanded }: {
  readonly item: PeerApprovalItem
  readonly answering: boolean
  readonly guarded: boolean
  readonly expanded: boolean
  readonly allowKey: string
  readonly rejectKey: string
  readonly expandKey: string
  readonly onToggleExpanded: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const kind = item.kind === 'exec' ? t('peer-approvals-kind-exec') : t('peer-approvals-kind-write')
  const text = item.command ?? item.path ?? ''
  const textLabel = item.kind === 'exec' ? t('peer-approvals-command') : t('peer-approvals-path')
  const textWidth = Math.max(1, columns - PANEL_CHROME_CELLS)
  const wrappedRows = wrapText(text, textWidth, 'wrap').split('\n').length
  const hidden = wrappedRows > PREVIEW_ROWS
  const previewHeight = Math.min(Math.max(wrappedRows, 1), PREVIEW_ROWS)
  const lineLabel = wrappedRows === 1
    ? t('peer-approvals-line', { lines: wrappedRows })
    : t('peer-approvals-lines', { lines: wrappedRows })
  const hint = wrappedRows === 1
    ? t('peer-approvals-scroll-hint-one', { expand: expandKey })
    : t('peer-approvals-scroll-hint', { lines: wrappedRows, expand: expandKey })
  const allowDisabled = answering || guarded
  const refuseDisabled = answering
  return <Box flexDirection="column" flexShrink={0} paddingLeft={2} paddingRight={2}>
    <Box flexDirection="row" gap={1}>
      <Text bold color="accent">{kind}</Text>
      <Text>{t('peer-approvals-from', { caller: item.caller })}</Text>
    </Box>
    <Box flexDirection="column" paddingLeft={2}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor>{textLabel}</Text>
        <Text dimColor>{lineLabel}</Text>
      </Box>
      {expanded
        ? <Text wrap="wrap">{text}</Text>
        : <ScrollBox height={previewHeight} flexShrink={0}>
            <Text wrap="wrap">{text}</Text>
          </ScrollBox>}
      {hidden && !expanded && <Box flexDirection="row" gap={2}>
        <Text dimColor>{hint}</Text>
        <Box onClick={onToggleExpanded}>
          <Text color="accent">{t('peer-approvals-expand')}</Text>
        </Box>
      </Box>}
      {expanded && <Box flexDirection="row" gap={2}>
        <Box onClick={onToggleExpanded}>
          <Text color="accent">{t('peer-approvals-collapse')}</Text>
        </Box>
      </Box>}
    </Box>
    {item.cwd !== undefined && <Box flexDirection="row" gap={1} paddingLeft={2}>
      <Text dimColor>{t('peer-approvals-folder')}</Text>
      <Text wrap="wrap">{item.cwd}</Text>
    </Box>}
    <Box flexDirection="row" gap={2} paddingLeft={2}>
      <Box onClick={() => { peerApprovalsView.answerDisplayed('rejected') }}>
        <Text color={refuseDisabled ? undefined : 'error'} dimColor={refuseDisabled}>{t('peer-approvals-refuse')}</Text>
      </Box>
      <Box onClick={() => { peerApprovalsView.answerDisplayed('allowed-once') }}>
        <Text color={allowDisabled ? undefined : 'success'} dimColor={allowDisabled}>{t('peer-approvals-allow-once')}</Text>
      </Box>
    </Box>
    <Text dimColor>{t('peer-approvals-hint', { allow: allowKey, reject: rejectKey })}</Text>
  </Box>
}

/**
 * Render the pending peer approvals above the composer.
 * @returns the compact panel, or nothing when there is nothing to show.
 */
export function PeerApprovalsPanel(): React.ReactNode {
  const snapshot = React.useSyncExternalStore(
    listener => peerApprovalsStore.subscribe(listener),
    () => peerApprovalsStore.getSnapshot(),
  )
  const expanded = React.useSyncExternalStore(
    listener => peerApprovalsView.subscribe(listener),
    () => peerApprovalsView.getExpanded(),
  )
  const first = snapshot.approvals[0]
  const firstId = first?.askId
  const [guarded, setGuarded] = React.useState(firstId !== undefined)
  React.useEffect(() => {
    peerApprovalsView.setDisplayed(firstId)
    if (firstId === undefined) {
      setGuarded(false)
      return undefined
    }
    setGuarded(true)
    const timer = setTimeout(() => { setGuarded(false) }, PEER_APPROVAL_ALLOW_GUARD_MS)
    return () => { clearTimeout(timer) }
  }, [firstId])
  if (snapshot.phase === 'absent' || snapshot.phase === 'idle') return null
  if (snapshot.approvals.length === 0 && snapshot.notice === null) return null
  const allowKey = effectiveComboDisplay('peerApprovalAllow')
  const rejectKey = effectiveComboDisplay('peerApprovalReject')
  const expandKey = effectiveComboDisplay('peerApprovalExpand')
  return <Box flexDirection="column" flexShrink={0} marginTop={1}>
    <Box flexDirection="row" justifyContent="space-between" paddingLeft={2} paddingRight={2}>
      <Text bold color="accent">{t('peer-approvals-title')}</Text>
      {snapshot.approvals.length > 0 && <Text dimColor>{t('peer-approvals-count', { count: snapshot.approvals.length })}</Text>}
    </Box>
    {snapshot.notice !== null && <Box flexDirection="row" gap={2} paddingLeft={2} paddingRight={2}>
      <Text color={snapshot.notice.kind === 'failed' ? 'error' : undefined}>
        {snapshot.notice.kind === 'already-settled'
          ? t('peer-approvals-already-settled')
          : t('peer-approvals-failed', { error: snapshot.notice.detail })}
      </Text>
      <Box onClick={() => { peerApprovalsStore.dismissNotice() }}>
        <Text dimColor>{t('peer-approvals-close')}</Text>
      </Box>
    </Box>}
    {first !== undefined && <PeerApprovalCard
      item={first}
      answering={snapshot.answering === first.askId}
      guarded={guarded}
      expanded={expanded}
      allowKey={allowKey}
      rejectKey={rejectKey}
      expandKey={expandKey}
      onToggleExpanded={() => { peerApprovalsView.toggleExpanded() }}
    />}
    {snapshot.approvals.length > 1 && <Box paddingLeft={2} paddingRight={2}>
      <Text dimColor>{t('peer-approvals-more', { count: snapshot.approvals.length - 1 })}</Text>
    </Box>}
  </Box>
}
