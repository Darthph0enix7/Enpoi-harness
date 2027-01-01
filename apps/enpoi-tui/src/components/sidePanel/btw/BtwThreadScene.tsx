/**
 * BtwThreadScene（btw 面板的 ⤢ 全屏）：完整问题与 Markdown 长文、线程
 * 滚动、composer 追问。Esc 返回侧栏，面板状态原样（mountPolicy=enabled
 * 不卸载，thread 与 draft 都在线程 store）。
 *
 * 键层级：composer 编辑（Esc 收起草稿、↑ 上到标题）> 场景动作（↑/↓ 选轮、
 * s 送聊天/撤回、c 复制、n/t/x/m、Ctrl+C 停止）> Esc 退出场景。选中态与
 * 侧栏面板同源（线程 store），两个形态的键位与落点逐条对齐。
 */
import React from 'react'
import { Box, Text, useInput, useTerminalSize, type ScrollBoxHandle } from '../../../ui.js'
import { t } from '../../../i18n.js'
import type { ChannelUi } from '../../../adapter/channel/ui-policy.js'
import { btwThreads } from './threads.js'
import { BtwComposer, btwComposerKey } from './BtwComposer.js'
import { useBtwComposerPaste } from './useBtwComposerPaste.js'
import { BtwThreadView } from './BtwThreadView.js'
import { BtwModelPickerView } from './BtwModelPickerView.js'
import { fitKeyHints } from '../../keyHints.js'
import {
  btwComposerHints,
  btwHeaderModelLabel,
  btwListHints,
  btwRefusalText,
  btwThreadPosition,
  useBtwThreadController,
} from './useBtwThread.js'
import type { ClipboardRead } from '../../../utils/clipboard.js'

export function BtwThreadScene({
  channel,
  onClose,
  onFocusChat,
  readClipboardOverride,
}: {
  readonly channel: ChannelUi
  readonly onClose: () => void
  /** 送聊天之后把焦点交回主输入框（宿主没接时只关场景）。 */
  readonly onFocusChat?: (() => void) | undefined
  /**
   * 测试缝：composer 的 Ctrl+V 走这里读剪贴板（默认真实平台读取），
   * 无头回归注入假 reader——与问卷面板 #786 的契约同型。
   */
  readonly readClipboardOverride?: (() => Promise<ClipboardRead>) | undefined
}): React.ReactNode {
  const { columns, rows } = useTerminalSize()
  const sessionId = channel.agentId
  const [composerFocus, setComposerFocus] = React.useState(true)
  const activateComposer = React.useCallback(() => { setComposerFocus(true) }, [])
  const caretRef = React.useRef(0)
  const [caret, setCaretState] = React.useState(0)
  const setCaret = (next: number): void => {
    caretRef.current = next
    setCaretState(next)
  }
  const [notice, setNotice] = React.useState<{ readonly text: string; readonly failure: boolean } | null>(null)
  const controller = useBtwThreadController({ sessionId, channel, visible: true, setNotice, setCaret, caretRef })
  const {
    thread,
    busy,
    turns,
    selectedId,
    selectedTurn,
    modelPicker,
    defaultRoute,
    submitDraft,
    stopActive,
    newTopic,
    cycleThread,
    closeThread,
    copySelected,
    sendToChat,
    attachedEntryOf,
    moveSelection,
    selectTurn: selectTurnStore,
  } = controller
  // Ctrl+V / Alt+V：与侧栏面板同一份实现（落点用实时草稿与 caret）。
  const paste = useBtwComposerPaste({ sessionId, caretRef, setCaret, setNotice, readClipboardOverride })
  const scrollRef = React.useRef<ScrollBoxHandle | null>(null)

  /** 点标题行：选中那一轮并离开编辑层（高亮只在列表态显示）。 */
  const selectTurn = React.useCallback((turnId: string) => {
    selectTurnStore(turnId)
    setComposerFocus(false)
  }, [selectTurnStore])

  useInput((input, key, event) => {
    if (modelPicker.open) {
      modelPicker.handleKey(input, key)
      event.stopImmediatePropagation()
      return
    }
    if (composerFocus) {
      if (key.ctrl && input === 'c' && stopActive()) {
        event.stopImmediatePropagation()
        return
      }
      const text = btwThreads.get(sessionId)?.draft ?? ''
      const result = btwComposerKey({ text, caret: caretRef.current }, input, key)
      if (result !== null) {
        event.stopImmediatePropagation()
        if (result.exitFocus === true) { setComposerFocus(false); return }
        if (result.submit === true) { submitDraft(); return }
        if (result.paste === true) { paste(); return }
        if (result.state !== undefined) {
          btwThreads.setDraft(sessionId, result.state.text)
          setCaret(result.state.caret)
          setNotice(null)
        }
        return
      }
      return
    }
    if (key.escape) {
      event.stopImmediatePropagation()
      onClose()
      return
    }
    if (key.ctrl && input === 'c') {
      if (stopActive()) event.stopImmediatePropagation()
      return
    }
    // ↑/↓ 只挪选中，滚动交给 BtwThreadView 的「最小揭示」（出了视口才滚）。
    if (key.upArrow) {
      event.stopImmediatePropagation()
      moveSelection(-1)
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      const list = btwThreads.get(sessionId)?.turns ?? []
      const current = btwThreads.selectedTurn(sessionId)
      const at = current === undefined ? list.length - 1 : list.findIndex(turn => turn.turnId === current.turnId)
      // 已在最后一条：↓ 回输入框（与输入框里按 ↑ 上到标题互为往返）。
      if (list.length === 0 || at === list.length - 1) { setComposerFocus(true); return }
      moveSelection(1)
      return
    }
    if (key.pageUp) { scrollRef.current?.scrollBy(-(rows - 4)); event.stopImmediatePropagation(); return }
    if (key.pageDown) { scrollRef.current?.scrollBy(rows - 4); event.stopImmediatePropagation(); return }
    // ink reports a plain Tab as key.tab with an empty input.
    // Enter/Tab 都回编辑层：列表态不是死胡同，一键继续问。
    if (key.tab || input === '\t' || key.return || /^[\r\n]+$/u.test(input)) { setComposerFocus(true); event.stopImmediatePropagation(); return }
    if (input === 'n' && !key.ctrl && !key.meta) {
      newTopic()
      event.stopImmediatePropagation()
      return
    }
    if (input === 't' && !key.ctrl && !key.meta) {
      cycleThread()
      event.stopImmediatePropagation()
      return
    }
    if (input === 'x' && !key.ctrl && !key.meta) {
      closeThread()
      event.stopImmediatePropagation()
      return
    }
    if (input === 'm' && !key.ctrl && !key.meta) {
      modelPicker.openPicker()
      event.stopImmediatePropagation()
      return
    }
    if (input === 's' && !key.ctrl && !key.meta) {
      const turn = btwThreads.selectedTurn(sessionId)
      if (turn !== undefined) sendToChat(turn, onFocusChat)
      event.stopImmediatePropagation()
      return
    }
    if (input === 'c' && !key.ctrl && !key.meta) {
      copySelected()
      event.stopImmediatePropagation()
    }
  })

  const position = btwThreadPosition(thread)
  const positionLabel = position !== undefined && position.total > 1 ? `${position.position}/${position.total}` : ''
  const modelLabel = btwHeaderModelLabel(thread, defaultRoute)
  const selectedAttached = selectedTurn !== undefined && attachedEntryOf(selectedTurn.turnId) !== undefined
  const hints = composerFocus ? btwComposerHints(busy) : btwListHints(selectedAttached, turns.length > 0)
  const refusalNotice = thread?.refusal === undefined
    ? undefined
    : { text: btwRefusalText(thread.refusal) ?? '', failure: true }
  const composerNotice = refusalNotice ?? notice

  return (
    <Box flexDirection="column" width={columns} height={rows} paddingX={1}>
      <Box flexDirection="row" width="100%" height={1} flexShrink={0}>
        <Text color="warning" bold>{t('btw-fullscreen-title')}</Text>
        {positionLabel !== '' && <Text dimColor>{'  ' + positionLabel}</Text>}
        <Text dimColor wrap="truncate">{'  ' + modelLabel}</Text>
      </Box>
      <Box flexDirection="row" width="100%" height={1} flexShrink={0}>
        <Text dimColor wrap="truncate">{fitKeyHints(hints, Math.max(1, columns - 2))}</Text>
      </Box>
      {modelPicker.open ? (
        <BtwModelPickerView
          picker={modelPicker}
          currentModel={thread?.model === undefined ? defaultRoute : `${thread.model.provider}/${thread.model.model}`}
        />
      ) : (
        <BtwThreadView
          thread={thread}
          width={columns - 2}
          height={Math.max(3, rows - 5)}
          alive
          selectedTurnId={composerFocus ? undefined : selectedId ?? undefined}
          onSelectTurn={selectTurn}
          scrollHandleRef={scrollRef}
        />
      )}
      <BtwComposer
        state={{ text: thread?.draft ?? '', caret }}
        focused={composerFocus}
        busy={busy}
        notice={composerNotice ?? undefined}
        width={columns - 2}
        onActivate={activateComposer}
      />
    </Box>
  )
}
