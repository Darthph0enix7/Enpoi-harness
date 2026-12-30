/**
 * Non-modal peer approval panel for the terminal UI.
 *
 * It sits in the bottom chrome above the composer, never takes the keyboard,
 * and never replaces the prompt. The user answers with the global shortcuts
 * (shown in the panel) or by clicking the two action rows; the Host's shared
 * waterfall makes first answer win and withdraws every other card.
 */
import React from 'react'
import { Box, ScrollBox, Text } from '../ui.js'
import { t } from '../i18n.js'
import { effectiveComboDisplay } from '../utils/keymap.js'
import { peerApprovalsStore, type PeerApprovalItem } from '../adapter/peer-approvals.js'

const PREVIEW_ROWS = 6

function PeerApprovalCard({ item, answering, allowKey, rejectKey }: {
  readonly item: PeerApprovalItem
  readonly answering: boolean
  readonly allowKey: string
  readonly rejectKey: string
}): React.ReactNode {
  const kind = item.kind === 'exec' ? t('peer-approvals-kind-exec') : t('peer-approvals-kind-write')
  const text = item.command ?? item.path ?? ''
  const textLabel = item.kind === 'exec' ? t('peer-approvals-command') : t('peer-approvals-path')
  const lines = text.split('\n').length
  const previewHeight = Math.min(Math.max(lines, 1), PREVIEW_ROWS)
  return <Box flexDirection="column" flexShrink={0} paddingLeft={2} paddingRight={2}>
    <Box flexDirection="row" gap={1}>
      <Text bold color="accent">{kind}</Text>
      <Text>{t('peer-approvals-from', { caller: item.caller })}</Text>
    </Box>
    <Box flexDirection="column" paddingLeft={2}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor>{textLabel}</Text>
        <Text dimColor>{t('peer-approvals-lines', { lines })}</Text>
      </Box>
      <ScrollBox height={previewHeight} flexShrink={0}>
        <Text wrap="wrap">{text}</Text>
      </ScrollBox>
      {lines > PREVIEW_ROWS && <Text dimColor>{t('peer-approvals-scroll-hint', { lines })}</Text>}
    </Box>
    {item.cwd !== undefined && <Box flexDirection="row" gap={1} paddingLeft={2}>
      <Text dimColor>{t('peer-approvals-folder')}</Text>
      <Text wrap="wrap">{item.cwd}</Text>
    </Box>}
    <Box flexDirection="row" gap={2} paddingLeft={2}>
      <Box onClick={() => { if (!answering) void peerApprovalsStore.answer(item.askId, 'rejected') }}>
        <Text color="error">{t('peer-approvals-refuse')}</Text>
      </Box>
      <Box onClick={() => { if (!answering) void peerApprovalsStore.answer(item.askId, 'allowed-once') }}>
        <Text color="success">{t('peer-approvals-allow-once')}</Text>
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
  if (snapshot.phase === 'absent' || snapshot.phase === 'idle') return null
  if (snapshot.approvals.length === 0 && snapshot.notice === null) return null
  const first = snapshot.approvals[0]
  const allowKey = effectiveComboDisplay('peerApprovalAllow')
  const rejectKey = effectiveComboDisplay('peerApprovalReject')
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
      allowKey={allowKey}
      rejectKey={rejectKey}
    />}
    {snapshot.approvals.length > 1 && <Box paddingLeft={2} paddingRight={2}>
      <Text dimColor>{t('peer-approvals-more', { count: snapshot.approvals.length - 1 })}</Text>
    </Box>}
  </Box>
}
