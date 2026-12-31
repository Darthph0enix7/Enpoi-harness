/**
 * The side chat panel: the current thread's turns, follow-ups, new thread,
 * stop, close, the shared model picker, and every typed failure line.
 *
 * The panel is a right-Sidebar tab, so opening it leaves the main chat and its
 * composer untouched. It keeps its own route (defaulting to the free model
 * group) and its own draft per session; the Host owns the in-memory threads.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type {
  ModelSelection, SideChatAskRequest, SideChatThreadView, SideChatTurnView,
} from '@deepseek-ai/dsh-api-remotes/client'
import { ModelSelect } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { Button, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SideChatFace, SideChatModelDirectoryFor } from './face.ts'
import { routeRequest } from './face.ts'
import { loadActiveThread, loadDraft, loadRoute, saveActiveThread, saveDraft, saveRoute } from './draft.ts'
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

/** A fresh caller-supplied thread id, valid for the Host's id grammar. */
function newThreadId(): string {
  return randomUUID()
}

/** Format one epoch millisecond value for the as-of line. */
function formatTime(epoch: number): string {
  try {
    return new Date(epoch).toLocaleString()
  } catch {
    return String(epoch)
  }
}

/** Whether a turn's error is the stopped state. */
function isStopped(error: string | undefined): boolean {
  return error !== undefined && /stopped/i.test(error)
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
  const [pending, setPending] = useState<SideChatTurnView | undefined>()
  const [error, setError] = useState<{ readonly code?: string; readonly message: string } | undefined>()
  const [stopping, setStopping] = useState(false)
  const [loading, setLoading] = useState(true)
  const activeRef = useRef<string | undefined>(activeThreadId)
  activeRef.current = activeThreadId
  const mounted = useRef<{ alive: boolean }>({ alive: true })
  const textarea = useRef<HTMLTextAreaElement>(null)
  useEffect(() => () => { mounted.current.alive = false }, [])
  const alive = (): boolean => mounted.current.alive

  const refresh = useCallback(async (preferred?: string | null): Promise<boolean> => {
    const result = await face.threads(sessionId)
    if (!alive()) return false
    if (!result.ok) {
      setError({ code: result.error.code, message: result.error.message })
      setLoading(false)
      return false
    }
    setThreads(result.value)
    setLoading(false)
    const target = preferred === null ? undefined : preferred ?? activeRef.current
    if (target !== undefined && result.value.some(thread => thread.threadId === target)) {
      setActiveThreadId(target)
      activeRef.current = target
      saveActiveThread(sessionId, target)
    } else if (target === undefined && preferred !== null && result.value.length > 0) {
      const latest = result.value[result.value.length - 1]
      if (latest !== undefined) {
        setActiveThreadId(latest.threadId)
        activeRef.current = latest.threadId
        saveActiveThread(sessionId, latest.threadId)
      }
    } else {
      setActiveThreadId(undefined)
      activeRef.current = undefined
      saveActiveThread(sessionId, undefined)
    }
    return true
  }, [face, sessionId])

  useEffect(() => {
    const savedThread = loadActiveThread(sessionId)
    activeRef.current = savedThread
    setActiveThreadId(savedThread)
    setDraft(loadDraft(sessionId))
    setRoute(loadRoute(sessionId))
    setPending(undefined)
    setError(undefined)
    setThreads([])
    setLoading(true)
    void refresh()
  }, [sessionId, refresh])

  const activeThread = threads.find(thread => thread.threadId === activeThreadId)
  const turns = activeThread?.turns ?? []
  const running = pending !== undefined || activeThread?.running === true
  const anyRunning = threads.some(thread => thread.running)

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
  const displayTurns = pending === undefined ? turns : [...turns, pending]
  const directory = useMemo(() => modelDirectoryFor(sessionId), [modelDirectoryFor, sessionId])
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
    setPending(optimistic)
    setError(undefined)
    setStopping(false)
    const request: SideChatAskRequest = {
      sessionId,
      question,
      ...activeThreadId === undefined ? { newThreadId: threadId } : { threadId: activeThreadId },
      ...routeRequest(route),
    }
    try {
      const result = await face.ask(request)
      if (!alive()) return
      if (!result.ok) {
        setError({ code: result.error.code, message: result.error.message })
      } else {
        setDraft('')
        saveDraft(sessionId, '')
      }
    } catch (failure: unknown) {
      if (!alive()) return
      setError({ message: failure instanceof Error ? failure.message : String(failure) })
    }
    await refresh(threadId)
    if (alive()) setPending(undefined)
  }, [activeThreadId, allowed, draft, face, refresh, route, running, sessionId])

  const stop = useCallback(async (): Promise<void> => {
    const threadId = activeRef.current
    if (threadId === undefined || stopping) return
    setStopping(true)
    const result = await face.stop(threadId)
    if (!alive()) return
    if (!result.ok) setError({ code: result.error.code, message: result.error.message })
    await refresh(threadId)
    if (alive()) setStopping(false)
  }, [activeThreadId, face, refresh, stopping])

  const close = useCallback(async (): Promise<void> => {
    const threadId = activeRef.current
    if (threadId === undefined) return
    const result = await face.close(threadId)
    if (!alive()) return
    if (!result.ok) setError({ code: result.error.code, message: result.error.message })
    setPending(undefined)
    setActiveThreadId(undefined)
    activeRef.current = undefined
    saveActiveThread(sessionId, undefined)
    await refresh(null)
  }, [activeThreadId, face, refresh, sessionId])

  const newThread = useCallback((): void => {
    setPending(undefined)
    setError(undefined)
    setActiveThreadId(undefined)
    activeRef.current = undefined
    saveActiveThread(sessionId, undefined)
    textarea.current?.focus()
  }, [sessionId])

  const onDraft = useCallback((value: string): void => {
    setDraft(value)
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
        <div className={css.threadTitle} data-side-chat-thread-title>
          <span className={css.threadLabel}>{t('header.threadTitle')}</span>
          <span className={css.threadQuestion}>{activeThread?.question ?? t('thread.none')}</span>
        </div>
        <div className={css.headerActions}>
          <Button size="sm" variant="outline" onClick={newThread} data-side-chat-new>
            {t('header.newThread')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => { void stop() }}
            disabled={!running || stopping}
            data-side-chat-stop
          >
            {stopping ? t('header.stopping') : t('header.stop')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => { void close() }}
            disabled={activeThreadId === undefined}
            data-side-chat-close
          >
            {t('header.closeThread')}
          </Button>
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
          const stopped = isStopped(turn.error)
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
                <p className={css.turnError} role="alert" data-side-chat-turn-error>{turn.error}</p>
              )}
              {(turn.answer !== undefined || turn.asOfSeq >= 0) && (
                <div className={css.meta}>
                  <span data-side-chat-model>
                    {turn.provider !== undefined && turn.model !== undefined
                      ? t('turn.model', { provider: turn.provider, model: turn.model })
                      : t('turn.noModel')}
                  </span>
                  <span data-side-chat-asof>
                    {turn.asOfSeq >= 0
                      ? t('turn.basedOn', { seq: turn.asOfSeq, time: formatTime(turn.asOf) })
                      : t('turn.basedOnEmpty')}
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
                    return Promise.resolve(true)
                  },
                }}
                t={modelT}
              />
            </div>
          ) : (
            <span className={css.pickerFallback}>{t('picker.unavailable')}</span>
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
