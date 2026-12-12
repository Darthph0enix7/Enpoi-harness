/**
 * Right-sidebar section: the current session's context/compaction runs, shown
 * beside the subagent-session list. Clicking a row scrolls the transcript to
 * that context card.
 */
import { useEffect, useRef, useState } from 'react'
import { ContextRunsList, type ContextRunsT } from './ContextRunsList.tsx'
import { fetchContextRuns, type ContextRunView } from './context-runs-client.ts'
import css from './ContextRuns.module.css'

/**
 * Refresh cadence while the pane is visible. The host caches the fold and the
 * transcript already carries the live context card, so this is a slow safety
 * refresh, not a 15 s log clone.
 */
const REFRESH_MS = 60_000

/** The section body (heading + list). */
export function ContextRunsSection({ sessionId, t }: { sessionId: string | undefined; t: ContextRunsT }) {
  const [runs, setRuns] = useState<readonly ContextRunView[]>([])
  const [loading, setLoading] = useState(sessionId !== undefined)
  const [error, setError] = useState(false)
  const sectionRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (sessionId === undefined) { setRuns([]); setLoading(false); setError(false); return }
    let cancelled = false
    let visible = false
    const read = async (): Promise<void> => {
      if (cancelled || !visible) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const answer = await fetchContextRuns(sessionId)
      if (cancelled) return
      setLoading(false)
      if (answer === undefined) { setError(true); return }
      setError(false)
      setRuns(answer.runs)
    }
    setLoading(true)
    const element = sectionRef.current
    const observer = typeof IntersectionObserver !== 'undefined' && element !== null
      ? new IntersectionObserver((entries) => {
        visible = entries.some(entry => entry.isIntersecting)
        if (visible) void read()
      })
      : undefined
    if (observer !== undefined && element !== null) observer.observe(element)
    else { visible = true; void read() }
    const onVisibility = (): void => { void read() }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    const timer = window.setInterval(() => { void read() }, REFRESH_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      observer?.disconnect()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [sessionId])

  return (
    <section ref={sectionRef} className={css.section} data-context-runs-section="">
      <div className={css.sectionHead}><span>{t('title')}</span></div>
      <ContextRunsList runs={runs} loading={loading} error={error} t={t} />
    </section>
  )
}
