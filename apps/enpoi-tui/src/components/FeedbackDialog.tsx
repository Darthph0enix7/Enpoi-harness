/**
 * Session feedback dialog: the TUI face of the Host's `sessionFeedback`
 * Remote, the same endpoint the Web feedback dialog posts to.
 *
 * Fields mirror the Web form: the free-text remark, one optional category,
 * the four share checkboxes, and Send/Cancel. Text editing follows the same
 * code-point caret contract as the plugin input dialog, so an emoji is never
 * split. Submission is non-blocking: the dialog closes, the Host records the
 * remark immediately, and its collect/triage/submit pipeline continues in
 * the background (the caller reports the outcome through a notification).
 *
 * @module components/FeedbackDialog
 */

import React from 'react'
import { Box, Text, useInput } from '../ui.js'
import { t } from '../i18n.js'
import { Pane } from './design-system/Pane.js'
import { HintLine } from './design-system/HintLine.js'
import { isPlainReturnInput } from '../utils/modifiers.js'
import {
  FEEDBACK_CATEGORIES,
  type FeedbackCategory,
  type FeedbackShareFlags,
} from '../adapter/enpoi-feedback.js'

/** One submitted dialog draft; the caller owns the Remote request. */
export interface FeedbackEntry {
  readonly text?: string
  readonly category?: FeedbackCategory
  readonly share: FeedbackShareFlags
}

/** Cap one single-line remark by code points (the Host bounds it again). */
const MAX_TEXT_POINTS = 2_000

const ROWS = ['text', 'category', 'systemInfo', 'context', 'session', 'message', 'send', 'cancel'] as const
type Row = typeof ROWS[number]
type ShareRow = Extract<Row, 'systemInfo' | 'context' | 'session' | 'message'>

const SHARE_ROWS: readonly ShareRow[] = ['systemInfo', 'context', 'session', 'message']

/** Literal key per share row (t() only accepts literal dictionary keys). */
const SHARE_LABELS: Record<ShareRow, 'feedback-share-systemInfo' | 'feedback-share-context' | 'feedback-share-session' | 'feedback-share-message'> = {
  systemInfo: 'feedback-share-systemInfo',
  context: 'feedback-share-context',
  session: 'feedback-share-session',
  message: 'feedback-share-message',
}

/** Literal key per Host category. */
const CATEGORY_LABELS: Record<FeedbackCategory, I18nFeedbackCategoryKey> = {
  'task-result': 'feedback-category-task-result',
  'instruction-following': 'feedback-category-instruction-following',
  'product-interaction': 'feedback-category-product-interaction',
  'service-stability': 'feedback-category-service-stability',
  'resource-cost': 'feedback-category-resource-cost',
  'security-privacy-permission': 'feedback-category-security-privacy-permission',
  other: 'feedback-category-other',
}

type I18nFeedbackCategoryKey =
  | 'feedback-category-task-result'
  | 'feedback-category-instruction-following'
  | 'feedback-category-product-interaction'
  | 'feedback-category-service-stability'
  | 'feedback-category-resource-cost'
  | 'feedback-category-security-privacy-permission'
  | 'feedback-category-other'

/** Labels for the fixed Host category vocabulary. */
function categoryLabel(category: FeedbackCategory | null): string {
  return category === null ? t('feedback-category-none') : t(CATEGORY_LABELS[category])
}

export function FeedbackDialog({
  onCancel,
  onSubmit,
}: {
  /** Close without sending. */
  readonly onCancel: () => void
  /** Hand the draft to the caller, which closes the dialog and runs the
   *  non-blocking Host record/pipeline. */
  readonly onSubmit: (entry: FeedbackEntry) => void
}): React.ReactNode {
  const [focus, setFocus] = React.useState<Row>('text')
  const focusRef = React.useRef<Row>('text')
  const [text, setText] = React.useState('')
  const textRef = React.useRef('')
  const [caret, setCaret] = React.useState(0)
  const caretRef = React.useRef(0)
  const [category, setCategory] = React.useState<FeedbackCategory | null>(null)
  const categoryRef = React.useRef<FeedbackCategory | null>(null)
  const [share, setShare] = React.useState<FeedbackShareFlags>({
    systemInfo: true,
    context: true,
    session: true,
    message: true,
  })
  const shareRef = React.useRef<FeedbackShareFlags>(share)

  const applyText = (next: string, nextCaret: number): void => {
    textRef.current = next
    caretRef.current = nextCaret
    setText(next)
    setCaret(nextCaret)
  }

  const setRow = (row: Row): void => {
    focusRef.current = row
    setFocus(row)
  }

  const moveFocus = (delta: number): void => {
    const current = ROWS.indexOf(focusRef.current)
    const next = (current + delta + ROWS.length) % ROWS.length
    const row = ROWS[next]
    if (row !== undefined) setRow(row)
  }

  const moveCategory = (delta: number): void => {
    const order: readonly (FeedbackCategory | null)[] = [null, ...FEEDBACK_CATEGORIES]
    const current = order.indexOf(categoryRef.current)
    const next = order[(current + delta + order.length) % order.length] ?? null
    categoryRef.current = next
    setCategory(next)
  }

  const toggleShare = (row: ShareRow): void => {
    const next = { ...shareRef.current, [row]: !shareRef.current[row] }
    shareRef.current = next
    setShare(next)
  }

  const submit = (): void => {
    onSubmit({
      ...(textRef.current.trim() === '' ? {} : { text: textRef.current }),
      ...(categoryRef.current === null ? {} : { category: categoryRef.current }),
      share: shareRef.current,
    })
  }

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) {
      onCancel()
      return
    }
    if (key.ctrl && (input === 's' || input === 'S')) {
      submit()
      return
    }
    if (key.tab) {
      moveFocus(key.shift ? -1 : 1)
      return
    }
    if (key.upArrow) {
      moveFocus(-1)
      return
    }
    if (key.downArrow) {
      moveFocus(1)
      return
    }
    const row = focusRef.current
    if (row === 'category') {
      if (key.leftArrow) { moveCategory(-1); return }
      if (key.rightArrow) { moveCategory(1); return }
      return
    }
    if (row === 'systemInfo' || row === 'context' || row === 'session' || row === 'message') {
      if (input === ' ' || isPlainReturnInput(input, key)) toggleShare(row)
      return
    }
    if (row === 'send') {
      if (isPlainReturnInput(input, key)) submit()
      return
    }
    if (row === 'cancel') {
      if (isPlainReturnInput(input, key)) onCancel()
      return
    }
    // Text editor.
    if (isPlainReturnInput(input, key)) {
      submit()
      return
    }
    const points = [...textRef.current]
    const at = caretRef.current
    if (key.backspace) {
      if (at > 0) {
        points.splice(at - 1, 1)
        applyText(points.join(''), at - 1)
      }
      return
    }
    if (key.delete) {
      if (at < points.length) {
        points.splice(at, 1)
        applyText(points.join(''), at)
      }
      return
    }
    if (key.leftArrow) {
      if (at > 0) applyText(textRef.current, at - 1)
      return
    }
    if (key.rightArrow) {
      if (at < points.length) applyText(textRef.current, at + 1)
      return
    }
    if (key.home) {
      applyText(textRef.current, 0)
      return
    }
    if (key.end) {
      applyText(textRef.current, points.length)
      return
    }
    if (input !== '' && !key.ctrl && !key.meta && !key.super) {
      const chunk = [...input]
      const room = MAX_TEXT_POINTS - points.length
      if (room <= 0) return
      const insert = chunk.slice(0, room).join('')
      points.splice(at, 0, ...chunk.slice(0, room))
      applyText(points.join(''), at + [...insert].length)
    }
  }, { isActive: true })

  const marker = (on: boolean): string => (on ? '[x]' : '[ ]')
  const bullet = (row: Row): string => (focus === row ? '❯' : ' ')
  const beforeCaret = [...text].slice(0, caret).join('')
  const afterCaret = [...text].slice(caret).join('')

  return (
    <Pane color="permission">
      <Box flexDirection="column">
        <Text color="remember" bold>{t('feedback-title')}</Text>
        <>
            <Box marginTop={1}>
              <Text dimColor>{t('feedback-text-label')}</Text>
              <Text>{` ${bullet('text')} `}</Text>
              <Text wrap="truncate">
                {beforeCaret}
                <Text inverse>{focus === 'text' ? ' ' : ''}</Text>
                {afterCaret}
              </Text>
            </Box>
            {text === '' && (
              <Text dimColor>{`   ${t('feedback-text-placeholder')}`}</Text>
            )}
            <Box marginTop={1}>
              <Text dimColor>{t('feedback-category-label')}</Text>
              <Text>{` ${bullet('category')} `}</Text>
              <Text color={category === null ? 'inactiveShimmer' : 'suggestion'}>{categoryLabel(category)}</Text>
              <Text dimColor>{`  ${t('feedback-category-hint')}`}</Text>
            </Box>
            <Box marginTop={1} flexDirection="column">
              <Text dimColor>{t('feedback-share-label')}</Text>
              {SHARE_ROWS.map(row => (
                <Text key={row}>
                  {` ${bullet(row)} ${marker(share[row])} ${t(SHARE_LABELS[row])}`}
                </Text>
              ))}
            </Box>
            <Box marginTop={1}>
              <Text color={focus === 'send' ? 'suggestion' : 'inactiveShimmer'}>
                {`${bullet('send')} ${t('feedback-submit')}`}
              </Text>
              <Text>{'   '}</Text>
              <Text color={focus === 'cancel' ? 'suggestion' : 'inactiveShimmer'}>
                {`${bullet('cancel')} ${t('feedback-cancel')}`}
              </Text>
            </Box>
        </>
      </Box>
      <Text dimColor italic>
        <HintLine text={t('feedback-hint')} />
      </Text>
    </Pane>
  )
}
