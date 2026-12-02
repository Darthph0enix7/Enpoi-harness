/**
 * Native-select mode: release the application's mouse capture and show one
 * message as plain text so the terminal's own drag-select and copy work. Esc
 * returns to the chat; the caller restores the previous mouse preference on
 * unmount and fully releases every tracking mode first (1000/1002/1003/1006/
 * 1015/1007 — see Ink.suspendMouseCapture).
 *
 * This is the fallback for terminals that cannot accept OSC 52 (Apple
 * Terminal), the reliable route over SSH where the client terminal is not
 * identifiable, and for anyone who prefers the native selection affordance.
 *
 * Deliberately NO border, NO padding/gutter and no markdown/emphasis in the
 * message area: the cells the terminal selects ARE the message bytes. The one
 * hint line is kept OUT of the scroll area at the bottom so a drag that starts
 * at the top edge of the message copies clean text.
 */
import React from 'react'
import { Box, ScrollBox, Text, useInput, useTerminalSize, type ScrollBoxHandle } from '../ui.js'
import { t } from '../i18n.js'

export function NativeSelectScene({
  title,
  text,
  meta,
  onClose,
}: {
  readonly title: string
  readonly text: string
  readonly meta?: string
  readonly onClose: () => void
}): React.ReactNode {
  const { rows, columns } = useTerminalSize()
  const scrollRef = React.useRef<ScrollBoxHandle>(null)
  useInput((input, key, event) => {
    if (key.escape) {
      event.stopImmediatePropagation()
      onClose()
      return
    }
    const handle = scrollRef.current
    if (handle == null) return
    if (key.pageUp) { handle.scrollBy(-Math.max(1, rows - 4)); event.stopImmediatePropagation() }
    else if (key.pageDown) { handle.scrollBy(Math.max(1, rows - 4)); event.stopImmediatePropagation() }
    else if (key.home) { handle.scrollTo(0); event.stopImmediatePropagation() }
    else if (key.end) { handle.scrollToBottom(); event.stopImmediatePropagation() }
    else if (input === 'g') { handle.scrollTo(0); event.stopImmediatePropagation() }
    else if (input === 'G') { handle.scrollToBottom(); event.stopImmediatePropagation() }
  })
  return (
    <Box flexDirection="column" width="100%" height="100%">
      {/* The selectable surface: full width, no padding, no border. */}
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden" width={columns}>
        <ScrollBox ref={scrollRef} flexDirection="column" flexGrow={1} flexShrink={1}>
          {/* No markdown, no emphasis, no wrapping directives: the cells the
              terminal selects ARE the message bytes (modulo terminal wrap). */}
          <Text>{text}</Text>
        </ScrollBox>
      </Box>
      {/* Chrome lives BELOW the text so a drag from the top never catches
          it. It is dim and truncated, never part of the message. */}
      <Box flexDirection="column" flexShrink={0}>
        <Text dimColor wrap="truncate">{t('native-select-title', { title })}</Text>
        <Text dimColor wrap="truncate">{t('native-select-hint')}</Text>
        {meta === undefined ? null : <Text dimColor wrap="truncate">{meta}</Text>}
      </Box>
    </Box>
  )
}
