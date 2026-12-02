/**
 * Full-screen draft editor for the launchpad composer.
 *
 * The session composer's ✎/⤢ expand affordance is part of PromptInput; the
 * launchpad owns a different (single-line) editor, so Wave 11 gives it a
 * matching full-screen surface rather than inventing a second chat page. This
 * is deliberately small: multi-line insert, caret movement, paste and submit.
 * It renders as an absolute cover inside the launchpad tree.
 * @module components/LaunchpadDraftEditor
 */
import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { t } from '../i18n.js'
import { usePageInset } from './PageMargin.js'

export interface LaunchpadDraftEditorProps {
  readonly text: string
  readonly caret: number
  readonly onChange: (text: string, caret: number) => void
  readonly onSubmit: (text: string) => void
  readonly onClose: () => void
}

/** Line-boundary helpers over a plain string (UTF-16 offsets, no wrapping). */
function lineBounds(text: string, at: number): { start: number; end: number } {
  const start = text.lastIndexOf('\n', Math.max(0, at - 1)) + 1
  const nextNewline = text.indexOf('\n', at)
  const end = nextNewline === -1 ? text.length : nextNewline
  return { start, end }
}

function moveVertical(text: string, at: number, delta: -1 | 1): number {
  const { start } = lineBounds(text, at)
  const column = at - start
  if (delta === -1) {
    if (start === 0) return 0
    const previousEnd = start - 1
    const previousStart = text.lastIndexOf('\n', previousEnd - 1) + 1
    return Math.min(previousStart + column, previousEnd)
  }
  const { end } = lineBounds(text, at)
  if (end === text.length) return text.length
  const nextStart = end + 1
  const nextEnd = text.indexOf('\n', nextStart)
  const limit = nextEnd === -1 ? text.length : nextEnd
  return Math.min(nextStart + column, limit)
}

export function LaunchpadDraftEditor({ text, caret, onChange, onSubmit, onClose }: LaunchpadDraftEditorProps): React.ReactNode {
  const inset = usePageInset()
  const size = useTerminalSize()
  const at = Math.max(0, Math.min(caret, text.length))
  const { start, end } = lineBounds(text, at)
  const lines = text.split('\n')
  const caretLine = text.slice(0, at).split('\n').length - 1
  const caretColumn = at - start

  useInput((input, key, event) => {
    if (key.escape) {
      onClose()
      event.stopImmediatePropagation()
      return
    }
    if (key.return && (key.ctrl || key.meta || key.super)) {
      onSubmit(text)
      event.stopImmediatePropagation()
      return
    }
    if (event?.isPasted === true && input !== '') {
      const next = text.slice(0, at) + input + text.slice(at)
      onChange(next, at + input.length)
      event.stopImmediatePropagation()
      return
    }
    if (key.return) {
      onChange(text.slice(0, at) + '\n' + text.slice(at), at + 1)
      event.stopImmediatePropagation()
      return
    }
    if (key.backspace) {
      if (at > 0) onChange(text.slice(0, at - 1) + text.slice(at), at - 1)
      event.stopImmediatePropagation()
      return
    }
    if (key.delete) {
      if (at < text.length) onChange(text.slice(0, at) + text.slice(at + 1), at)
      event.stopImmediatePropagation()
      return
    }
    if (key.leftArrow) {
      onChange(text, Math.max(start, at - 1))
      event.stopImmediatePropagation()
      return
    }
    if (key.rightArrow) {
      onChange(text, Math.min(end, at + 1))
      event.stopImmediatePropagation()
      return
    }
    if (key.upArrow) {
      onChange(text, moveVertical(text, at, -1))
      event.stopImmediatePropagation()
      return
    }
    if (key.downArrow) {
      onChange(text, moveVertical(text, at, 1))
      event.stopImmediatePropagation()
      return
    }
    if (key.home) {
      onChange(text, start)
      event.stopImmediatePropagation()
      return
    }
    if (key.end) {
      onChange(text, end)
      event.stopImmediatePropagation()
      return
    }
    if (!key.ctrl && !key.meta && !key.super && input !== '') {
      onChange(text.slice(0, at) + input + text.slice(at), at + input.length)
      event.stopImmediatePropagation()
    }
  })

  return (
    <Box
      position="absolute"
      top={-inset.y}
      left={-inset.x}
      width={size.columns + 2 * inset.x}
      height={size.rows + 2 * inset.y}
      flexDirection="column"
      backgroundColor="inputBackground"
      opaque
      paddingX={1}
      onClick={(event: { stopImmediatePropagation(): void }) => { event.stopImmediatePropagation() }}
    >
      <Text color="remember" bold wrap="truncate">{t('launchpad-editor-title')}</Text>
      <Text dimColor wrap="truncate">{t('launchpad-editor-hint')}</Text>
      <Box flexDirection="column" flexGrow={1} marginTop={1} overflow="hidden">
        {lines.map((line, index) => {
          if (index !== caretLine) {
            return <Text key={index} wrap="truncate">{line === '' ? ' ' : line}</Text>
          }
          const before = line.slice(0, caretColumn)
          const onCaret = line.charAt(caretColumn) || ' '
          const after = line.slice(caretColumn + (line.length > caretColumn ? 1 : 0))
          return (
            <Text key={index} wrap="truncate">
              {before}
              <Text backgroundColor="suggestion" color="inputBackground">{onCaret}</Text>
              {after}
            </Text>
          )
        })}
      </Box>
    </Box>
  )
}
