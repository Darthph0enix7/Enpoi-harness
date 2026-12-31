/**
 * Non-modal peer approval panel for the terminal UI.
 *
 * It sits in the bottom chrome above the composer, never takes the keyboard,
 * and never replaces the prompt. The user answers with the global shortcuts
 * (shown in the panel) or by clicking the two action rows; the Host's shared
 * waterfall makes first answer win and withdraws every other card. Allow is
 * guarded for 700 ms after the displayed card changes, and keys and clicks
 * always target the card that was displayed.
 *
 * Session asks (permission requests and questions from chats, including chats
 * another agent started) render here too: a permission ask shows its tool,
 * reason, requester, and needs-user line; a question shows its options as
 * clickable rows.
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
  visiblePeerApprovals,
  type PeerApprovalItem,
  type PeerApprovalQuestion,
} from '../adapter/peer-approvals.js'

const PREVIEW_ROWS = 6
/** Card padding (2 + 2) plus the text block's left padding (2). */
const PANEL_CHROME_CELLS = 6

function kindLabel(item: PeerApprovalItem): string {
  switch (item.kind) {
    case 'exec': return t('peer-approvals-kind-exec')
    case 'write': return t('peer-approvals-kind-write')
    case 'approval': return t('peer-approvals-kind-approval')
    case 'question': return t('peer-approvals-kind-question')
  }
}

function QuestionBody({ item }: { readonly item: PeerApprovalItem }): React.ReactNode {
  const questions = item.questions ?? []
  const [selected, setSelected] = React.useState<Record<string, string[]>>({})
  const multi = questions.some(question => question.multiSelect === true)
  const toggle = (question: PeerApprovalQuestion, value: string): void => {
    if (question.multiSelect === true) {
      setSelected((current) => {
        const existing = current[question.id] ?? []
        return {
          ...current,
          [question.id]: existing.includes(value) ? existing.filter(item => item !== value) : [...existing, value],
        }
      })
      return
    }
    void peerApprovalsStore.answerQuestion(item.askId, { answers: [{ id: question.id, selected: [value] }] })
  }
  const submit = (): void => {
    const answers = questions.map(question => ({ id: question.id, selected: selected[question.id] ?? [] }))
    if (answers.some(answer => answer.selected.length === 0)) return
    void peerApprovalsStore.answerQuestion(item.askId, { answers })
  }
  return <Box flexDirection="column" paddingLeft={2}>
    {questions.map(question => <Box key={question.id} flexDirection="column">
      <Text dimColor>{question.header ?? t('peer-approvals-question')}</Text>
      <Text wrap="wrap">{question.question}</Text>
      {question.detail !== undefined && <Text dimColor wrap="wrap">{question.detail}</Text>}
      {(question.options ?? []).length > 0
        ? <Box flexDirection="row" gap={2} flexWrap="wrap">
          {(question.options ?? []).map(option => {
            const value = option.optionId ?? option.label
            const active = (selected[question.id] ?? []).includes(value)
            return <Box key={value} onClick={() => { toggle(question, value) }}>
              <Text color={active ? 'accent' : undefined}>{active ? `[x] ${option.label}` : option.label}</Text>
            </Box>
          })}
        </Box>
        : <Text dimColor>{t('peer-approvals-answer-in-chat')}</Text>}
    </Box>)}
    {multi && <Box onClick={submit}>
      <Text color="accent">{t('peer-approvals-answer')}</Text>
    </Box>}
    {!multi && questions.length === 0 && <Text dimColor>{t('peer-approvals-answer-in-chat')}</Text>}
  </Box>
}

function PeerApprovalCard({ item, answering, guarded, expanded, allowKey, rejectKey, onToggleExpanded }: {
  readonly item: PeerApprovalItem
  readonly answering: boolean
  readonly guarded: boolean
  readonly expanded: boolean
  readonly allowKey: string
  readonly rejectKey: string
  readonly onToggleExpanded: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const kind = kindLabel(item)
  const isQuestion = item.kind === 'question'
  const text = item.command ?? item.path ?? item.summary ?? item.reason ?? ''
  const textLabel = item.command !== undefined
    ? t('peer-approvals-command')
    : item.path !== undefined
      ? t('peer-approvals-path')
      : item.summary !== undefined
        ? t('peer-approvals-summary')
        : t('peer-approvals-reason')
  const textWidth = Math.max(1, columns - PANEL_CHROME_CELLS)
  const wrappedRows = text === '' ? 0 : wrapText(text, textWidth, 'wrap').split('\n').length
  const hidden = wrappedRows > PREVIEW_ROWS
  const previewHeight = Math.min(Math.max(wrappedRows, 1), PREVIEW_ROWS)
  const lineLabel = wrappedRows === 1
    ? t('peer-approvals-line', { lines: wrappedRows })
    : t('peer-approvals-lines', { lines: wrappedRows })
  const hint = wrappedRows === 1
    ? t('peer-approvals-scroll-hint-one')
    : t('peer-approvals-scroll-hint', { lines: wrappedRows })
  const allowDisabled = answering || guarded
  const refuseDisabled = answering
  const requester = item.requester
  const requesterDevice = requester?.device ?? item.device ?? item.caller
  return <Box flexDirection="column" flexShrink={0} paddingLeft={2} paddingRight={2}>
    <Box flexDirection="row" gap={1}>
      <Text bold color="accent">{kind}</Text>
      <Text>{t('peer-approvals-from', { caller: item.caller })}</Text>
    </Box>
    {requester !== undefined && <Box paddingLeft={2}>
      <Text dimColor>{requester.kind === 'agent'
        ? t('peer-approvals-requester-agent', { device: requesterDevice })
        : t('peer-approvals-requester-user', { device: requesterDevice })}</Text>
    </Box>}
    {item.needsUser === true && <Box paddingLeft={2}>
      <Text color="warning">{t('peer-approvals-needs-user')}{item.needsUserReason === undefined || item.needsUserReason === '' ? '' : `: ${item.needsUserReason}`}</Text>
    </Box>}
    {item.offline === true && <Box paddingLeft={2}>
      <Text dimColor>{t('peer-approvals-offline')}</Text>
    </Box>}
    {item.toolName !== undefined && <Box flexDirection="row" gap={1} paddingLeft={2}>
      <Text dimColor>{t('peer-approvals-tool')}</Text>
      <Text>{item.toolName}</Text>
    </Box>}
    {isQuestion
      ? <QuestionBody item={item} />
      : text !== '' && <Box flexDirection="column" paddingLeft={2}>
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
      </Box>}
    {item.cwd !== undefined && <Box flexDirection="row" gap={1} paddingLeft={2}>
      <Text dimColor>{t('peer-approvals-folder')}</Text>
      <Text wrap="wrap">{item.cwd}</Text>
    </Box>}
    {!isQuestion && <Box flexDirection="row" gap={2} paddingLeft={2}>
      <Box onClick={() => { peerApprovalsView.answerDisplayed('rejected') }}>
        <Text color={refuseDisabled ? undefined : 'error'} dimColor={refuseDisabled}>{t('peer-approvals-refuse')}</Text>
      </Box>
      <Box onClick={() => { peerApprovalsView.answerDisplayed('allowed-once') }}>
        <Text color={allowDisabled ? undefined : 'success'} dimColor={allowDisabled}>{t('peer-approvals-allow-once')}</Text>
      </Box>
    </Box>}
    {!isQuestion && <Text dimColor>{t('peer-approvals-hint', { allow: allowKey, reject: rejectKey })}</Text>}
  </Box>
}

/**
 * Render the pending peer approvals above the composer.
 * @returns the compact panel, or nothing when there is nothing to show.
 */
export function PeerApprovalsPanel({ openSessionId }: { readonly openSessionId?: string } = {}): React.ReactNode {
  const snapshot = React.useSyncExternalStore(
    listener => peerApprovalsStore.subscribe(listener),
    () => peerApprovalsStore.getSnapshot(),
  )
  const expanded = React.useSyncExternalStore(
    listener => peerApprovalsView.subscribe(listener),
    () => peerApprovalsView.getExpanded(),
  )
  // The open chat already renders its own prompt for a local ask; hide the
  // duplicate card. Cards for other chats or devices stay visible.
  const visible = visiblePeerApprovals(snapshot.approvals, openSessionId)
  const first = visible[0]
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
  if (visible.length === 0 && snapshot.notice === null) return null
  const allowKey = effectiveComboDisplay('peerApprovalAllow')
  const rejectKey = effectiveComboDisplay('peerApprovalReject')
  return <Box flexDirection="column" flexShrink={0} marginTop={1}>
    <Box flexDirection="row" justifyContent="space-between" paddingLeft={2} paddingRight={2}>
      <Text bold color="accent">{t('peer-approvals-title')}</Text>
      {visible.length > 0 && <Text dimColor>{t('peer-approvals-count', { count: visible.length })}</Text>}
    </Box>
    {snapshot.notice !== null && <Box flexDirection="row" gap={2} paddingLeft={2} paddingRight={2}>
      <Text color={snapshot.notice.kind === 'failed' ? 'error' : undefined}>
        {snapshot.notice.kind === 'already-settled'
          ? t('peer-approvals-already-settled')
          : snapshot.notice.kind === 'unreachable'
            ? t('peer-approvals-unreachable')
            : snapshot.notice.kind === 'refused'
              ? t('peer-approvals-refused')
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
      onToggleExpanded={() => { peerApprovalsView.toggleExpanded() }}
    />}
    {visible.length > 1 && <Box paddingLeft={2} paddingRight={2}>
      <Text dimColor>{t('peer-approvals-more', { count: visible.length - 1 })}</Text>
    </Box>}
  </Box>
}
