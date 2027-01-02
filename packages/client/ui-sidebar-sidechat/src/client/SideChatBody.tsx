/**
 * The side chat panel: the current thread's turns, follow-ups, new thread,
 * stop, close, the shared model picker, and every typed failure line.
 *
 * The panel is a right-Sidebar tab, so opening it leaves the main chat and its
 * composer untouched. It keeps its own route (defaulting to the free model
 * group) and its own draft per session; the Host owns the in-memory threads.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type {
  ModelSelection, SideChatAskRequest, SideChatThreadView, SideChatTurnView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { ModelSelect, getModelGroupsSnapshot, subscribeModelGroups } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import {
  Button, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconPlusOutlineRegular, IconStopFillRegular, MarkdownText, Menu,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SideChatFace, SideChatModelDirectoryFor } from './face.ts'
import { routeHint, routeRequest } from './face.ts'
import { hasSavedRoute, loadActiveThread, loadDraft, loadRoute, saveActiveThread, saveDraft, saveRoute } from './draft.ts'
import { sideChatErrorKey } from './errors.ts'
import type {} from './locales.ts'
import css from './SideChatBody.module.css'

/** The panel's composed slot props plus its injected Remote and picker faces. */
export type SideChatBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'sidebarChat'>
  & {
    /** Bound sideChat Remote operations. */
    readonly face: SideChatFace
    /** Resolve the shared model directory for the current session. */
    readonly modelDirectoryFor: SideChatModelDirectoryFor
    /** The shared model picker's own copy seat. */
    readonly modelT: TranslateNS<'model'>
  }

/** Poll interval while a thread is running without a local pending ask. */
export const SIDE_CHAT_POLL_MS = 1500

/** Failures that happen before the Host creates or records a turn. */
const PRE_THREAD_ERROR_CODES = new Set(['side-chat/no-free-model', 'side-chat/invalid-route', 'side-chat/busy'])

interface PendingAsk {
  readonly requestId: number
  readonly threadId: string
  readonly turn: SideChatTurnView
}

/** A fresh caller-supplied thread id, valid for the Host's id grammar. */
function newThreadId(): string {
  return randomUUID()
}

/** Format one epoch millisecond value for the as-of tooltip. */
function formatTime(epoch: number): string {
  try {
    return new Date(epoch).toLocaleString()
  } catch {
    return String(epoch)
  }
}

/** Short clock for the as-of line. */
function formatClock(epoch: number): string {
  try {
    return new Date(epoch).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return String(epoch)
  }
}

/**
 * Render the side chat panel.
 * @param props - slot props, Remote face, model directory resolver, and copy seats.
 * @returns the panel body.
 */
export function SideChatBody(props: SideChatBodyProps): ReactNode {
  const { sessionId, t, face, modelDirectoryFor, modelT, useAccess } = props
  const allowed = useAccess('sideChat/ask')
  const [threads, setThreads] = useState<readonly SideChatThreadView[]>([])
  const [activeThreadId, setActiveThreadId] = useState<string | undefined>(() => loadActiveThread(sessionId))
  const [draft, setDraft] = useState<string>(() => loadDraft(sessionId))
  const [route, setRoute] = useState<ModelSelection>(() => loadRoute(sessionId))
  const [pending, setPending] = useState<PendingAsk | undefined>()
  const [error, setError] = useState<{ readonly code?: string; readonly message: string } | undefined>()
  const [stopping, setStopping] = useState(false)
  const [loading, setLoading] = useState(true)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const activeRef = useRef<string | undefined>(activeThreadId)
  activeRef.current = activeThreadId
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const draftRef = useRef(draft)
  draftRef.current = draft
  const pendingRef = useRef<PendingAsk | undefined>(pending)
  pendingRef.current = pending
  const requestSeq = useRef(0)
  const mounted = useRef<{ alive: boolean }>({ alive: true })
  const textarea = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    mounted.current.alive = true
    return () => { mounted.current.alive = false }
  }, [])
  const alive = (): boolean => mounted.current.alive

  const refresh = useCallback(async (
    preferred?: string | null,
    options?: { readonly select?: boolean; readonly autoSelect?: boolean },
  ): Promise<readonly SideChatThreadView[] | undefined> => {
    const requestSession = sessionId
    const result = await face.threads(requestSession)
    if (!alive() || sessionRef.current !== requestSession) return undefined
    if (!result.ok) {
      setError({ code: result.error.code, message: result.error.message })
      setLoading(false)
      return undefined
    }
    setThreads(result.value)
    setLoading(false)
    if (options?.select === false) return result.value
    const target = preferred === null ? undefined : preferred ?? activeRef.current
    if (target !== undefined && result.value.some(thread => thread.threadId === target)) {
      setActiveThreadId(target)
      activeRef.current = target
      saveActiveThread(sessionId, target)
    } else if (target === undefined && preferred !== null && options?.autoSelect === true && result.value.length > 0) {
      const latest = result.value[result.value.length - 1]
      if (latest !== undefined) {
        setActiveThreadId(latest.threadId)
        activeRef.current = latest.threadId
        saveActiveThread(sessionId, latest.threadId)
      }
    } else if (target !== undefined || preferred === null) {
      setActiveThreadId(undefined)
      activeRef.current = undefined
      saveActiveThread(sessionId, undefined)
    }
    return result.value
  }, [face, sessionId])

  useEffect(() => {
    const savedThread = loadActiveThread(sessionId)
    activeRef.current = savedThread
    setActiveThreadId(savedThread)
    setDraft(loadDraft(sessionId))
    const savedRoute = loadRoute(sessionId)
    setRoute(savedRoute)
    if (!hasSavedRoute(sessionId)) {
      void face.defaultRoute?.().then((configured) => {
        if (!alive() || sessionRef.current !== sessionId || configured === undefined || configured === '' || configured === 'free') return
        const slash = configured.indexOf('/')
        const next: ModelSelection = slash > 0 && slash < configured.length - 1
          ? { provider: configured.slice(0, slash), model: configured.slice(slash + 1) }
          : { provider: '', model: '', chain: configured }
        setRoute(next)
      }).catch(() => undefined)
    }
    setPending(undefined)
    setError(undefined)
    setThreads([])
    setLoading(true)
    void refresh(undefined, { autoSelect: true })
  }, [sessionId, refresh])

  const activeThread = threads.find(thread => thread.threadId === activeThreadId)
  const turns = activeThread?.turns ?? []
  const activePending = pending !== undefined && pending.threadId === activeThreadId ? pending : undefined
  const running = activePending !== undefined || activeThread?.running === true
  const anyRunning = threads.some(thread => thread.running) || pending !== undefined

  useEffect(() => {
    if (!anyRunning || pending !== undefined) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      if (cancelled || document.visibilityState === 'hidden') return
      timer = setTimeout(() => {
        timer = undefined
        if (cancelled || document.visibilityState === 'hidden') return
        void refresh().then(() => { if (!cancelled) schedule() })
      }, SIDE_CHAT_POLL_MS)
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        if (timer === undefined) schedule()
      } else if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [anyRunning, pending, refresh])
  const hostHasPendingTurn = activePending !== undefined
    && turns.some(turn => turn.running && turn.question === activePending.turn.question)
  const displayTurns = activePending === undefined || hostHasPendingTurn ? turns : [...turns, activePending.turn]
  const directory = useMemo(() => modelDirectoryFor(sessionId), [modelDirectoryFor, sessionId])
  const modelGroups = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)
  const routeInfo = useMemo(
    () => routeHint(route, id => modelGroups.find(group => group.id === id)),
    [route, modelGroups],
  )
  const threadItems = useMemo(() => [...threads].reverse().map(thread => ({
    id: thread.threadId,
    label: thread.running ? `${thread.question} · ${t('turn.running')}` : thread.question,
  })), [threads, t])
  const switchThread = useCallback((threadId: string): void => {
    setActiveThreadId(threadId)
    activeRef.current = threadId
    saveActiveThread(sessionId, threadId)
    setError(undefined)
    setSwitcherOpen(false)
  }, [sessionId])
  const markdownLabels = useMemo(() => ({
    code: {
      copyLabel: t('copy'),
      copiedLabel: t('copied'),
      toolbarLabels: {
        codeLabel: t('codeBlock.title'),
        wrapLabel: t('codeBlock.wrap'),
        unwrapLabel: t('codeBlock.unwrap'),
      },
    },
    footnotes: t('markdown.footnotes'),
  }), [t])

  const ask = useCallback(async (): Promise<void> => {
    const question = draft.trim()
    if (question === '' || running || !allowed) return
    const routeResult = routeRequest(route, id => modelGroups.find(group => group.id === id))
    if (!routeResult.ok) {
      setError({ code: routeResult.code, message: routeResult.message })
      return
    }
    const requestSession = sessionId
    const requestId = ++requestSeq.current
    const threadId = activeThreadId ?? newThreadId()
    if (activeThreadId === undefined) {
      setActiveThreadId(threadId)
      activeRef.current = threadId
      saveActiveThread(sessionId, threadId)
    }
    const optimistic: SideChatTurnView = {
      question,
      asOfSeq: -1,
      asOf: Date.now(),
      truncated: false,
      time: Date.now(),
      running: true,
    }
    const pendingAsk: PendingAsk = { requestId, threadId, turn: optimistic }
    setPending(pendingAsk)
    pendingRef.current = pendingAsk
    setError(undefined)
    setStopping(false)
    setDraft('')
    draftRef.current = ''
    saveDraft(sessionId, '')
    const request: SideChatAskRequest = {
      sessionId,
      question,
      ...activeThreadId === undefined ? { newThreadId: threadId } : { threadId: activeThreadId },
      ...routeResult.fields,
    }
    let failure: { readonly code?: string; readonly message: string } | undefined
    try {
      const result = await face.ask(request)
      if (!alive() || sessionRef.current !== requestSession) return
      if (!result.ok) failure = { code: result.error.code, message: result.error.message }
    } catch (error: unknown) {
      if (!alive() || sessionRef.current !== requestSession) return
      failure = { message: error instanceof Error ? error.message : String(error) }
    }
    setPending((current) => {
      if (current?.requestId === requestId) {
        pendingRef.current = undefined
        return undefined
      }
      return current
    })
    const stillActive = activeRef.current === threadId
    const refreshed = await refresh(stillActive ? threadId : undefined, { select: stillActive })
    if (failure !== undefined) {
      if (stillActive) setError(failure)
      const recorded = refreshed === undefined
        ? !PRE_THREAD_ERROR_CODES.has(failure.code ?? '')
        : refreshed.find(thread => thread.threadId === threadId)?.turns.some(turn => turn.question === question) === true
      if (stillActive && draftRef.current === '' && !recorded) {
        setDraft(question)
        draftRef.current = question
        saveDraft(sessionId, question)
      }
    }
  }, [activeThreadId, allowed, draft, face, modelGroups, refresh, route, running, sessionId])

  const stop = useCallback(async (): Promise<void> => {
    const threadId = activeRef.current
    if (threadId === undefined || stopping) return
    const requestSession = sessionId
    setStopping(true)
    const result = await face.stop(threadId)
    if (!alive() || sessionRef.current !== requestSession) return
    if (!result.ok) setError({ code: result.error.code, message: result.error.message })
    await refresh(threadId)
    if (alive() && sessionRef.current === requestSession) setStopping(false)
  }, [face, refresh, sessionId, stopping])

  const close = useCallback(async (): Promise<void> => {
    const threadId = activeRef.current
    if (threadId === undefined) return
    const requestSession = sessionId
    const result = await face.close(threadId)
    if (!alive() || sessionRef.current !== requestSession) return
    if (!result.ok) setError({ code: result.error.code, message: result.error.message })
    setPending(current => current?.threadId === threadId ? undefined : current)
    if (pendingRef.current?.threadId === threadId) pendingRef.current = undefined
    setActiveThreadId(undefined)
    activeRef.current = undefined
    saveActiveThread(sessionId, undefined)
    await refresh(null)
  }, [face, refresh, sessionId])

  const newThread = useCallback((): void => {
    setError(undefined)
    setActiveThreadId(undefined)
    activeRef.current = undefined
    saveActiveThread(sessionId, undefined)
    if (pendingRef.current !== undefined) void refresh(undefined, { select: false })
    textarea.current?.focus()
  }, [refresh, sessionId])

  const onDraft = useCallback((value: string): void => {
    setDraft(value)
    draftRef.current = value
    saveDraft(sessionId, value)
  }, [sessionId])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    void ask()
  }, [ask])

  const errorLine = error === undefined
    ? undefined
    : t(sideChatErrorKey(error.code), { message: error.message })

  return (
    <div className={css.page} data-side-chat-page aria-busy={running}>
      <div className={css.header}>
        <div className={css.switcher} data-side-chat-switcher>
          <Menu
            open={switcherOpen}
            onClose={() => { setSwitcherOpen(false) }}
            anchor={(
              <Button
                size="sm"
                variant="ghost"
                onClick={() => { setSwitcherOpen(open => !open) }}
                disabled={threads.length === 0}
                aria-haspopup="menu"
                aria-expanded={switcherOpen}
                aria-label={t('thread.switcher')}
                title={activeThread?.question ?? t('thread.none')}
                data-side-chat-switcher-button
              >
                <span className={css.switcherLabel}>{activeThread?.question ?? t('thread.none')}</span>
                <IconChevronDownOutlineRegular size={12} />
              </Button>
            )}
            items={threadItems}
            selectedId={activeThreadId}
            onSelect={switchThread}
            align="start"
            portal
            compact
          />
        </div>
        <div className={css.headerActions}>
          <Button
            size="sm"
            variant="outline"
            icon={<IconPlusOutlineRegular size={14} />}
            onClick={newThread}
            aria-label={t('header.newThread')}
            title={t('header.newThread')}
            data-side-chat-new
          />
          <Button
            size="sm"
            variant="outline"
            icon={<IconStopFillRegular size={14} />}
            onClick={() => { void stop() }}
            disabled={!running || stopping}
            aria-label={stopping ? t('header.stopping') : t('header.stop')}
            title={stopping ? t('header.stopping') : t('header.stop')}
            data-side-chat-stop
          />
          <Button
            size="sm"
            variant="ghost"
            icon={<IconCloseOutlineRegular size={14} />}
            onClick={() => { void close() }}
            disabled={activeThreadId === undefined}
            aria-label={t('header.closeThread')}
            title={t('header.closeThread')}
            data-side-chat-close
          />
        </div>
      </div>

      {running && <p className={css.runningLine} role="status">{t('header.running')}</p>}
      {errorLine !== undefined && <p className={css.errorBanner} role="alert" data-side-chat-error>{errorLine}</p>}

      <div className={css.turns} role="log" aria-live="polite" data-side-chat-turns>
        {displayTurns.length === 0 && !loading && (
          <div className={css.empty} data-side-chat-empty>
            <p className={css.emptyTitle}>{t('empty.title')}</p>
            <p className={css.emptyDescription}>{t('empty.description')}</p>
          </div>
        )}
        {displayTurns.map((turn, index) => {
          const stopped = turn.errorCode === 'side-chat/stopped'
          const failed = turn.error !== undefined && !stopped
          const state = turn.running ? 'running' : stopped ? 'stopped' : failed ? 'failed' : turn.truncated ? 'truncated' : 'answered'
          return (
            <article key={`${String(turn.time)}-${String(index)}`} className={css.turn} data-side-chat-turn data-state={state}>
              <div className={css.turnHead}>
                <span className={css.speaker}>{t('turn.question')}</span>
                {turn.running && <span className={css.badge} data-side-chat-badge="running">{t('turn.running')}</span>}
                {turn.truncated && <span className={css.badgeWarn} data-side-chat-badge="truncated">{t('turn.truncated')}</span>}
                {stopped && <span className={css.badge} data-side-chat-badge="stopped">{t('turn.stopped')}</span>}
                {failed && <span className={css.badgeError} data-side-chat-badge="failed">{t('turn.failed')}</span>}
              </div>
              <p className={css.question} data-side-chat-question>{turn.question}</p>
              {turn.answer !== undefined && (
                <>
                  <div className={css.turnHead}>
                    <span className={css.speaker}>{t('turn.answer')}</span>
                  </div>
                  <div className={css.answer} data-side-chat-answer>
                    <MarkdownText text={turn.answer} labels={markdownLabels} variant="compact" />
                  </div>
                </>
              )}
              {turn.error !== undefined && (
                <p className={css.turnError} role="alert" data-side-chat-turn-error>
                  {turn.errorCode !== undefined
                    ? t(sideChatErrorKey(turn.errorCode), { message: turn.error })
                    : turn.error}
                </p>
              )}
              {(turn.answer !== undefined || turn.asOfSeq >= 0) && (
                <div className={css.meta}>
                  <span data-side-chat-model>
                    {turn.provider !== undefined && turn.model !== undefined
                      ? t('turn.model', { provider: turn.provider, model: turn.model })
                      : t('turn.noModel')}
                  </span>
                  <span
                    data-side-chat-asof
                    title={turn.asOfSeq >= 0
                      ? t('turn.basedOn', { seq: turn.asOfSeq, time: formatTime(turn.asOf) })
                      : undefined}
                  >
                    {turn.asOfSeq >= 0 ? formatClock(turn.asOf) : t('turn.basedOnEmpty')}
                  </span>
                </div>
              )}
            </article>
          )
        })}
      </div>

      <form className={css.composer} onSubmit={(event) => { event.preventDefault(); void ask() }}>
        <div className={css.composerTop}>
          <span className={css.pickerLabel}>{t('picker.label')}</span>
          {directory !== undefined ? (
            <div className={css.picker} data-side-chat-picker>
              <ModelSelect
                locked={running || !allowed}
                available
                directory={directory.store}
                load={() => { void directory.load() }}
                select={() => Promise.resolve(true)}
                compact
                override={{
                  current: route,
                  select: (selection) => {
                    setRoute(selection)
                    saveRoute(sessionId, selection)
                    void face.saveDefaultRoute?.(selection)
                    return Promise.resolve(true)
                  },
                }}
                t={modelT}
              />
            </div>
          ) : (
            <span className={css.pickerFallback}>{t('picker.unavailable')}</span>
          )}
          {routeInfo.kind === 'head' && (
            <span className={css.pickerHint} data-side-chat-route-hint>
              {t('picker.groupHead', { group: routeInfo.group, provider: routeInfo.provider, model: routeInfo.model })}
            </span>
          )}
          {routeInfo.kind === 'unavailable' && (
            <span className={css.pickerHintError} data-side-chat-route-hint>
              {t('picker.groupUnavailable', { group: routeInfo.group })}
            </span>
          )}
        </div>
        <textarea
          ref={textarea}
          className={css.input}
          value={draft}
          onChange={(event) => { onDraft(event.target.value) }}
          onKeyDown={onKeyDown}
          placeholder={allowed ? t('composer.placeholder') : t('composer.disabled')}
          aria-label={t('composer.placeholder')}
          disabled={!allowed}
          rows={3}
          data-side-chat-input
        />
        <div className={css.composerActions}>
          <span className={css.hint}>{t('composer.hint')}</span>
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={!allowed || running || draft.trim() === ''}
            data-side-chat-send
          >
            {t('composer.send')}
          </Button>
        </div>
      </form>
    </div>
  )
}
