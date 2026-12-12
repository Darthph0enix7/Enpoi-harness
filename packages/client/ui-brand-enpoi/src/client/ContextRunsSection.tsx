/**
 * Right-sidebar section: the current session's context/compaction runs, shown
 * beside the subagent-session list. Clicking a row scrolls the transcript to
 * that context card.
 */
import { useEffect, useState } from 'react'
import { ContextRunsList, type ContextRunsT } from './ContextRunsList.tsx'
import { fetchContextRuns, type ContextRunView } from './context-runs-client.ts'
import css from './ContextRuns.module.css'

/** Refresh cadence while the pane is mounted. */
const REFRESH_MS = 15_000

/** The section body (heading + list). */
export function ContextRunsSection({ sessionId, t }: { sessionId: string | undefined; t: ContextRunsT }) {
  const [runs, setRuns] = useState<readonly ContextRunView[]>([])
  const [loading, setLoading] = useState(sessionId !== undefined)
  const [error, setError] = useState(false)

  useEffect(() => {
    if (sessionId === undefined) { setRuns([]); setLoading(false); setError(false); return }
    let cancelled = false
    const read = async (): Promise<void> => {
      const answer = await fetchContextRuns(sessionId)
      if (cancelled) return
      setLoading(false)
      if (answer === undefined) { setError(true); return }
      setError(false)
      setRuns(answer.runs)
    }
    void read()
    const timer = window.setInterval(() => { void read() }, REFRESH_MS)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [sessionId])

  return (
    <section className={css.section} data-context-runs-section="">
      <div className={css.sectionHead}><span>{t('title')}</span></div>
      <ContextRunsList runs={runs} loading={loading} error={error} t={t} />
    </section>
  )
}
