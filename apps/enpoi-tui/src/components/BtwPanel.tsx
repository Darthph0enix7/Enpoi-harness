/**
 * BtwPanelFallback：btw 侧栏面板未启用时的 /btw 浮层。同一问答只在一处
 * 呈现，Chat 只在面板未启用时挂它。
 *
 * 内容是当前 session 的 btw 线程（只读：无 composer、无 attach）。键位：
 * Esc/Enter/Space 关闭（关闭即中止在途的一轮，由 Chat 接线）、↑/↓ 滚动、
 * c 复制、Ctrl+C 停止、n 新话题、t 切换、x 关闭线程；浮层打开时吞掉其余
 * 所有键。底部提示如何启用 btw 面板，不替用户改面板列表。
 */
import React from 'react'
import { Box, Text, useInput, useTerminalSize, type ScrollBoxHandle } from '../ui.js'
import { t } from '../i18n.js'
import { isPlainReturnInput } from '../utils/modifiers.js'
import { truncateWidth } from '../trajectory/format.js'
import { stringWidth } from '../ink/stringWidth.js'
import { BtwThreadView } from './sidePanel/btw/BtwThreadView.js'
import {
  btwHeaderModelLabel,
  btwOverlayHint,
  btwRefusalText,
  btwThreadPosition,
  useBtwPolling,
} from './sidePanel/btw/useBtwThread.js'
import type { ChannelUi } from '../adapter/channel/ui-policy.js'
import type { BtwThreadSnapshot } from './sidePanel/btw/threads.js'

export function BtwPanelFallback({
  thread,
  channel,
  onClose,
  onCopy,
  onStop,
  onNewTopic,
  onCycleThread,
  onCloseThread,
}: {
  readonly thread: BtwThreadSnapshot | undefined
  readonly channel?: ChannelUi
  readonly onClose: () => void
  readonly onCopy: (answer: string) => void
  readonly onStop?: () => void
  readonly onNewTopic?: () => void
  readonly onCycleThread?: () => void
  readonly onCloseThread?: () => void
}): React.ReactNode {
  const scrollRef = React.useRef<ScrollBoxHandle | null>(null)
  const { rows, columns } = useTerminalSize()
  const sessionId = channel?.agentId ?? thread?.sessionId ?? ''
  useBtwPolling({ sessionId, channel, visible: channel !== undefined, needsRefresh: thread?.needsRefresh === true })
  const busy = thread !== undefined && thread.activeTurnId !== null

  useInput((input, key, event) => {
    // A pasted chunk can carry the return flag; it must not close the
    // overlay (closing aborts the side question in flight).
    if (key.escape || isPlainReturnInput(input, key) || input === ' ') {
      event.stopImmediatePropagation()
      onClose()
      return
    }
    if (key.ctrl && input === 'c') {
      event.stopImmediatePropagation()
      if (busy) onStop?.()
      return
    }
    if (key.upArrow || key.downArrow) {
      event.stopImmediatePropagation()
      scrollRef.current?.scrollBy(key.upArrow ? -3 : 3)
      return
    }
    if (input === 'c' && !key.ctrl) {
      event.stopImmediatePropagation()
      const latest = latestAnswer(thread)
      if (latest !== '') onCopy(latest)
      return
    }
    if (input === 'n' && !key.ctrl && !key.meta) {
      event.stopImmediatePropagation()
      onNewTopic?.()
      return
    }
    if (input === 't' && !key.ctrl && !key.meta) {
      event.stopImmediatePropagation()
      onCycleThread?.()
      return
    }
    if (input === 'x' && !key.ctrl && !key.meta) {
      event.stopImmediatePropagation()
      onCloseThread?.()
      return
    }
    // 浮层拥有键盘：吞掉其余一切，不泄漏进身后的输入框。
    event.stopImmediatePropagation()
  })

  const title = thread !== undefined && thread.turns.length > 0 ? thread.turns[0].question : ''
  const modelLabel = btwHeaderModelLabel(thread)
  const position = btwThreadPosition(thread)
  const positionLabel = position !== undefined && position.total > 1 ? `${position.position}/${position.total}` : ''
  const headWidth = stringWidth(t('panel-title-btw')) + 1
    + (positionLabel === '' ? 0 : stringWidth(positionLabel) + 1)
    + stringWidth(modelLabel) + 1
  const refusalText = btwRefusalText(thread?.refusal)
  const hint = btwOverlayHint({
    busy,
    canStop: onStop !== undefined,
    canNew: onNewTopic !== undefined,
    canCycle: onCycleThread !== undefined,
    canCloseThread: onCloseThread !== undefined,
  })

  return (
    <Box flexDirection="column">
      <Box flexDirection="row" width="100%" flexShrink={0}>
        <Text color="warning" bold>{t('panel-title-btw')} </Text>
        {positionLabel !== '' && <Text dimColor>{positionLabel} </Text>}
        <Text dimColor>{modelLabel} </Text>
        <Text dimColor wrap="truncate">{truncateWidth(title, Math.max(4, columns - headWidth - 1))}</Text>
      </Box>
      <Box flexDirection="column" maxHeight={Math.max(5, rows - 11)}>
        <BtwThreadView
          thread={thread}
          width={columns}
          height={Math.max(5, rows - 13)}
          alive
          scrollHandleRef={scrollRef}
        />
      </Box>
      {refusalText !== undefined && (
        <Text color="error" wrap="truncate">{refusalText}</Text>
      )}
      <Text dimColor wrap="truncate">{truncateWidth(hint, Math.max(1, columns - 1))}</Text>
      <Box onClick={settled(thread) ? () => { const latest = latestAnswer(thread); if (latest !== '') onCopy(latest) } : undefined}>
        <Text dimColor wrap="truncate">{t('btw-panel-unavailable')}</Text>
      </Box>
    </Box>
  )
}

function latestAnswer(thread: BtwThreadSnapshot | undefined): string {
  if (thread === undefined) return ''
  for (let index = thread.turns.length - 1; index >= 0; index -= 1) {
    const turn = thread.turns[index]
    if (turn.answer !== '') return turn.answer
  }
  return ''
}

function settled(thread: BtwThreadSnapshot | undefined): boolean {
  const active = thread?.turns.find(turn => turn.turnId === thread.activeTurnId)
  return thread === undefined || active === undefined || active.answer !== '' || active.phase === 'failed'
}
