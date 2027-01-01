/**
 * Shared btw thread behaviour for the side panel, full-screen scene and the
 * narrow overlay. Keeping submit/stop/cycle/close/polling/hints here stops the
 * three views from drifting apart.
 */
import React from 'react'
import { t } from '../../../i18n.js'
import { setClipboard } from '../../../ink/termio/osc.js'
import { getBtwContextBudget, getBtwContextTurns } from '../../../tuiDisplayPrefs.js'
import { useModelPicker } from '../../../screens/chat/useModelPicker.js'
import type { ChannelUi } from '../../../adapter/channel/ui-policy.js'
import type { LlmModelInfo, LlmProviderInfo } from '../../../adapter/ports/channel-view.js'
import type { KeyHint } from '../../keyHints.js'
import { btwThreads, type BtwRefusal, type BtwSubmitResult, type BtwThreadSnapshot, type BtwThreadSummary, type BtwTurn } from './threads.js'

/** Poll interval while a visible view has a host-running turn. */
export const BTW_POLL_MS = 1500

export function useBtwThread(sessionId: string): BtwThreadSnapshot | undefined {
  return React.useSyncExternalStore(btwThreads.subscribe, () => btwThreads.get(sessionId))
}

/** Read the live context settings once per submit. */
export function btwContextOptions(): { readonly recentTurnsLimit: number; readonly contextBudget: number } {
  return { recentTurnsLimit: getBtwContextTurns(), contextBudget: getBtwContextBudget() }
}

/** Submit one question in the shown thread (host thread protocol). */
export function btwSubmit(sessionId: string, channel: ChannelUi, text: string): BtwSubmitResult {
  return btwThreads.submit(sessionId, text, (question, options) => channel.sideQuestion(question, options), {
    ...btwContextOptions(),
    hostThreads: true,
  })
}

/**
 * Stop only the shown thread's running answer. A locally started ask aborts
 * through its controller (the Enpoi backend's abort listener calls
 * sideChatStop); a host-running turn (needsRefresh) is stopped explicitly.
 */
export function btwStopActive(sessionId: string, channel: ChannelUi): boolean {
  const snapshot = btwThreads.get(sessionId)
  if (snapshot === undefined || snapshot.activeTurnId === null) return false
  const hostRunning = snapshot.needsRefresh
  const hostThreadId = snapshot.hostThreadId ?? snapshot.threadId
  const stopped = btwThreads.abortActive(sessionId)
  if (hostRunning) {
    try {
      void channel.sideChatStop(hostThreadId).catch(() => undefined)
    } catch {
      // A synchronous throw from a partial fixture must not break the stop.
    }
  }
  return stopped
}

export function btwNewTopic(sessionId: string, channel: ChannelUi): void {
  btwThreads.newTopic(sessionId)
  channel.notify(t('btw-thread-clear'), { timeoutMs: 2500 })
}

export function btwCloseThread(sessionId: string, channel: ChannelUi): void {
  btwThreads.closeThread(sessionId, (id) => {
    try {
      void channel.sideChatClose(id).catch(() => undefined)
    } catch {
      // A synchronous throw from a partial fixture must not break the close.
    }
  })
}

/** Combined host + local thread list for the `t` cycle (deduped by id). */
export function btwCycleThreads(snapshot: BtwThreadSnapshot | undefined): readonly BtwThreadSummary[] {
  if (snapshot === undefined) return []
  const byId = new Map<string, BtwThreadSummary>()
  for (const thread of snapshot.threads) byId.set(thread.threadId, thread)
  for (const local of snapshot.localThreads) {
    const existing = byId.get(local.threadId)
    if (existing === undefined) {
      byId.set(local.threadId, local)
    } else {
      byId.set(local.threadId, {
        ...existing,
        question: existing.question !== '' ? existing.question : local.question,
        running: existing.running || local.running,
      })
    }
  }
  return [...byId.values()]
}

/** Position of the shown thread in the cycle list (1-based). */
export function btwThreadPosition(
  snapshot: BtwThreadSnapshot | undefined,
): { readonly position: number; readonly total: number } | undefined {
  if (snapshot === undefined) return undefined
  const list = btwCycleThreads(snapshot)
  if (list.length === 0) return undefined
  const currentId = snapshot.hostThreadId ?? snapshot.threadId
  const index = list.findIndex(thread => thread.threadId === currentId)
  return { position: index < 0 ? 1 : index + 1, total: list.length }
}

/**
 * Cycle to the next thread, including local threads the host does not list
 * yet. A closed thread is filtered by the store's tombstones, so an older
 * in-flight list response cannot bring it back.
 */
const cycleInFlight = new Set<string>()

export async function btwCycleThread(
  sessionId: string,
  channel: ChannelUi,
): Promise<{ readonly position: number; readonly total: number; readonly running: boolean } | undefined> {
  // Ignore a second press while the first list request is still in flight.
  if (cycleInFlight.has(sessionId)) return undefined
  cycleInFlight.add(sessionId)
  try {
    let hostThreads: Awaited<ReturnType<ChannelUi['sideChatThreads']>> = []
    try {
      hostThreads = await channel.sideChatThreads()
    } catch {
      hostThreads = []
    }
    btwThreads.refreshThreads(sessionId, hostThreads)
    const snapshot = btwThreads.get(sessionId)
    if (snapshot === undefined) return undefined
    const combined = btwCycleThreads(snapshot)
    if (combined.length === 0) return undefined
    const currentId = snapshot.hostThreadId ?? snapshot.threadId
    const index = combined.findIndex(thread => thread.threadId === currentId)
    const nextIndex = (index + 1) % combined.length
    const next = combined.at(nextIndex)
    if (next === undefined) return undefined
    const hostNext = hostThreads.find(thread => thread.threadId === next.threadId)
    if (hostNext !== undefined) btwThreads.switchThread(sessionId, hostNext)
    else btwThreads.showThread(sessionId, next.threadId)
    const info = { position: nextIndex + 1, total: combined.length, running: next.running }
    channel.notify(
      t(info.running ? 'btw-thread-cycle-running' : 'btw-thread-cycle', { position: info.position, total: info.total }),
      { timeoutMs: 1500 },
    )
    return info
  } finally {
    cycleInFlight.delete(sessionId)
  }
}

export function btwAttachedEntryOf(channel: ChannelUi, turnId: string): { readonly id: string; readonly truncated?: boolean } | undefined {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- runtime guard: partial fixture channels
  return (channel.attachedContexts ?? []).find(entry => entry.sourceId === turnId)
}

export function btwAttachTurn(channel: ChannelUi, turn: BtwTurn): boolean {
  if (turn.phase !== 'completed') return false
  if (typeof channel.attachContext !== 'function') return false
  channel.attachContext({
    source: 'panel',
    sourceId: turn.turnId,
    title: '/btw: ' + turn.question,
    content: turn.answer,
  })
  const staged = btwAttachedEntryOf(channel, turn.turnId)
  channel.notify(
    staged?.truncated === true ? t('btw-thread-answer-truncated') : t('btw-thread-answer-attached'),
    { color: 'success' },
  )
  return true
}

export function btwSendToChat(channel: ChannelUi, turn: BtwTurn, focusChat?: () => void): void {
  const staged = btwAttachedEntryOf(channel, turn.turnId)
  if (staged !== undefined) {
    if (typeof channel.detachContext === 'function') channel.detachContext(staged.id)
    channel.notify(t('panel-context-detached'), { color: 'success' })
    return
  }
  if (btwAttachTurn(channel, turn)) focusChat?.()
}

export function btwCopyTurn(channel: ChannelUi, turn: BtwTurn): void {
  void setClipboard(turn.answer)
  channel.notify(t('copied-chars', { n: turn.answer.length }), { timeoutMs: 1500 })
}

export function btwCopySelected(sessionId: string, channel: ChannelUi): void {
  const turn = btwThreads.selectedTurn(sessionId)
  if (turn !== undefined && turn.answer !== '') {
    btwCopyTurn(channel, turn)
    return
  }
  const latest = [...(btwThreads.get(sessionId)?.turns ?? [])].reverse().find(candidate => candidate.phase === 'completed')
  if (latest !== undefined) btwCopyTurn(channel, latest)
}

/** Model that will be used next, plus the model that answered the last finished turn. */
export function btwHeaderModel(thread: BtwThreadSnapshot | undefined, defaultRoute = 'free'): { readonly next: string; readonly answered?: string } {
  const next = thread?.model === undefined ? defaultRoute : `${thread.model.provider}/${thread.model.model}`
  const answeredTurn = thread === undefined
    ? undefined
    : [...thread.turns].reverse().find(turn => turn.phase === 'completed' && turn.model !== undefined)
  const answered = answeredTurn === undefined ? undefined : `${answeredTurn.provider ?? ''}/${answeredTurn.model}`
  return { next, ...answered === undefined ? {} : { answered } }
}

export function btwHeaderModelLabel(thread: BtwThreadSnapshot | undefined, defaultRoute = 'free'): string {
  const model = btwHeaderModel(thread, defaultRoute)
  return model.answered !== undefined && model.answered !== model.next ? `${model.next} → ${model.answered}` : model.next
}

export function btwRefusalText(refusal: BtwRefusal | undefined): string | undefined {
  if (refusal === undefined) return undefined
  return t(refusal.reason === 'congested' ? 'btw-refusal-congested' : 'btw-refusal-busy')
}

export function btwComposerHints(busy: boolean): readonly KeyHint[] {
  return [
    { keys: 'Esc', label: t('btw-hint-commands') },
    ...busy ? [{ keys: 'Ctrl+C', label: t('btw-hint-stop') }] : [],
    { keys: '↑', label: t('btw-hint-select') },
  ]
}

export function btwListHints(selectedAttached: boolean, hasTurns: boolean): readonly KeyHint[] {
  return [
    { keys: 'n', label: t('btw-hint-new') },
    { keys: 't', label: t('btw-hint-thread') },
    { keys: 'x', label: t('btw-hint-close') },
    { keys: 'm', label: t('btw-hint-model') },
    ...hasTurns ? [
      { keys: 's', label: t(selectedAttached ? 'btw-hint-unsend' : 'btw-hint-send') },
      { keys: 'c', label: t('btw-hint-copy') },
    ] : [],
    { keys: '↑/↓', label: t('btw-hint-select') },
  ]
}

/** Overlay hint: only keys the overlay actually binds. */
export function btwOverlayHint(opts: {
  readonly busy: boolean
  readonly canStop: boolean
  readonly canNew: boolean
  readonly canCycle: boolean
  readonly canCloseThread: boolean
}): string {
  const parts = [
    `Esc ${t('btw-hint-close')}`,
    `↑/↓ ${t('btw-hint-scroll')}`,
    `c ${t('btw-hint-copy')}`,
    ...opts.canNew ? [`n ${t('btw-hint-new')}`] : [],
    ...opts.canCycle ? [`t ${t('btw-hint-thread')}`] : [],
    ...opts.canCloseThread ? [`x ${t('btw-hint-close')}`] : [],
    ...opts.canStop && opts.busy ? [`Ctrl+C ${t('btw-hint-stop')}`] : [],
  ]
  return parts.join(' · ')
}

/** Poll sideChatThreads while visible and the shown thread has a host-running turn. */
export function useBtwPolling(opts: {
  readonly sessionId: string
  readonly channel: Pick<ChannelUi, 'sideChatThreads'> | undefined
  readonly visible: boolean
  readonly needsRefresh: boolean
  /** Test seam; production uses BTW_POLL_MS. */
  readonly intervalMs?: number
}): void {
  const { sessionId, channel, visible, needsRefresh, intervalMs = BTW_POLL_MS } = opts
  const channelRef = React.useRef(channel)
  channelRef.current = channel
  const sessionRef = React.useRef(sessionId)
  sessionRef.current = sessionId
  React.useEffect(() => {
    if (!visible || !needsRefresh || channelRef.current === undefined) return undefined
    let live = true
    let inFlight = false
    const poll = (): void => {
      if (!live || inFlight) return
      const current = channelRef.current
      if (current === undefined) return
      inFlight = true
      void Promise.resolve().then(() => current.sideChatThreads()).then((threads) => {
        if (!live) return
        btwThreads.refreshThreads(sessionRef.current, threads)
      }).catch(() => {
        // A failed poll must not end polling or spam errors.
      }).finally(() => {
        inFlight = false
      })
    }
    poll()
    const timer = setInterval(poll, intervalMs)
    timer.unref()
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [visible, needsRefresh, sessionId, intervalMs])
}

/** The Host's configured default route, re-read when the panel opens and after each ask. */
export function useBtwDefaultRoute(channel: ChannelUi, visible: boolean, turnCount: number): string {
  const [route, setRoute] = React.useState('free')
  React.useEffect(() => {
    if (!visible) return undefined
    let live = true
    void Promise.resolve().then(() => channel.sideChatDefaultRoute()).then((next) => {
      if (live) setRoute(next)
    }).catch(() => undefined)
    return () => { live = false }
  }, [channel, visible, turnCount])
  return route
}

/** Put the caret at the end when a late refusal restored the draft. */
export function useBtwRefusalCaret(
  thread: BtwThreadSnapshot | undefined,
  caretRef?: React.RefObject<number>,
  setCaret?: (next: number) => void,
): void {
  const fallbackRef = React.useRef(0)
  const ref = caretRef ?? fallbackRef
  const previousDraftRef = React.useRef(thread?.draft ?? '')
  const previousRefusalAtRef = React.useRef<number | undefined>(thread?.refusal?.at)
  React.useEffect(() => {
    const draft = thread?.draft ?? ''
    const refusalAt = thread?.refusal?.at
    const previousDraft = previousDraftRef.current
    const previousRefusalAt = previousRefusalAtRef.current
    previousDraftRef.current = draft
    previousRefusalAtRef.current = refusalAt
    if (refusalAt === undefined || refusalAt === previousRefusalAt) return
    if (draft === '') return
    if (previousDraft === '' || ref.current > draft.length) setCaret?.(draft.length)
  }, [thread?.draft, thread?.refusal?.at, ref, setCaret])
}

/** Shared model picker state for the panel and the full-screen scene. */
export function useBtwModelPicker(channel: ChannelUi, sessionId: string) {
  const [open, setOpen] = React.useState(false)
  const [models, setModels] = React.useState<readonly LlmModelInfo[]>([])
  const [providers, setProviders] = React.useState<readonly LlmProviderInfo[]>([])
  const [modelsLoading, setModelsLoading] = React.useState(false)
  const picker = useModelPicker({
    channel,
    models,
    providers,
    recents: undefined,
    open,
    onPick: (model, effort) => {
      btwThreads.setModel(sessionId, model.provider, model.id, effort)
      setOpen(false)
    },
    onCancel: () => { setOpen(false) },
  })
  const openPicker = React.useCallback(() => {
    setOpen(true)
    setModelsLoading(true)
    void Promise.all([channel.listModels(), channel.listProviders()]).then(([nextModels, nextProviders]) => {
      setModels(nextModels)
      setProviders(nextProviders)
      setModelsLoading(false)
    }).catch(() => { setModelsLoading(false) })
  }, [channel])
  const closePicker = React.useCallback(() => { setOpen(false) }, [])
  const handleKey = React.useCallback((
    input: string,
    key: Parameters<typeof picker.handleKey>[1] & { readonly return_?: boolean },
  ) => {
    const plainReturn = key.return_ === true || key.return || /^[\r\n]+$/u.test(input)
    picker.handleKey(input, key, plainReturn)
  }, [picker])
  return { open, setOpen, openPicker, closePicker, picker, modelsLoading, handleKey }
}

/** Shared controller used by the side panel and the full-screen scene. */
export function useBtwThreadController(opts: {
  readonly sessionId: string
  readonly channel: ChannelUi
  readonly visible: boolean
  readonly setNotice?: (notice: { readonly text: string; readonly failure: boolean } | null) => void
  readonly setCaret?: (next: number) => void
  readonly caretRef?: React.RefObject<number>
}) {
  const { sessionId, channel, visible, setNotice, setCaret, caretRef } = opts
  const thread = useBtwThread(sessionId)
  const busy = thread !== undefined && thread.activeTurnId !== null
  const turns = thread?.turns ?? []
  const selectedId = thread?.selectedTurnId ?? null
  const selectedTurn = turns.find(turn => turn.turnId === selectedId)
  const modelPicker = useBtwModelPicker(channel, sessionId)
  const defaultRoute = useBtwDefaultRoute(channel, visible, turns.length)
  useBtwPolling({ sessionId, channel, visible, needsRefresh: thread?.needsRefresh === true })
  useBtwRefusalCaret(thread, caretRef, setCaret)

  const submitDraft = React.useCallback((): boolean => {
    const text = btwThreads.get(sessionId)?.draft ?? ''
    if (text.trim() === '') return false
    const result = btwSubmit(sessionId, channel, text)
    if (!result.ok) {
      setNotice?.(null)
      return false
    }
    btwThreads.setDraft(sessionId, '')
    setCaret?.(0)
    setNotice?.(null)
    return true
  }, [sessionId, channel, setNotice, setCaret])

  const stopActive = React.useCallback((): boolean => btwStopActive(sessionId, channel), [sessionId, channel])
  const newTopic = React.useCallback((): void => {
    btwNewTopic(sessionId, channel)
    setNotice?.(null)
  }, [sessionId, channel, setNotice])
  const cycleThread = React.useCallback((): void => { void btwCycleThread(sessionId, channel) }, [sessionId, channel])
  const closeThread = React.useCallback((): void => {
    btwCloseThread(sessionId, channel)
    setNotice?.(null)
  }, [sessionId, channel, setNotice])
  const copySelected = React.useCallback((): void => { btwCopySelected(sessionId, channel) }, [sessionId, channel])
  const sendToChat = React.useCallback((turn: BtwTurn, focusChat?: () => void): void => {
    btwSendToChat(channel, turn, focusChat)
  }, [channel])
  const attachedEntryOf = React.useCallback((turnId: string) => btwAttachedEntryOf(channel, turnId), [channel])
  const moveSelection = React.useCallback((delta: number): BtwTurn | undefined => btwThreads.moveSelection(sessionId, delta), [sessionId])
  const selectTurn = React.useCallback((turnId: string): void => { btwThreads.select(sessionId, turnId) }, [sessionId])

  return {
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
    selectTurn,
  }
}
