/**
 * Session-header chip: the current session's context runs in a title-line
 * dropdown. Mirrors the right-sidebar section and scrolls the transcript to a
 * run's context card on click.
 */
import { useEffect, useState } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the ui-conversation SlotMap merge (the header actions).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ContextRunsList, type ContextRunsT } from './ContextRunsList.tsx'
import { fetchContextRuns, type ContextRunView } from './context-runs-client.ts'
import css from './ContextRuns.module.css'

/** Header-action props plus the injected copy namespace. */
export type ContextRunsChipProps =
  PropsRuntime<'conversation.session.header.actions'>
  & InjectFace<{ t: ContextRunsT }>

/** Render the chip and its run dropdown; hidden until at least one run exists. */
export function ContextRunsChip({ sessionId, t }: ContextRunsChipProps) {
  const [open, setOpen] = useState(false)
  const [runs, setRuns] = useState<readonly ContextRunView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    void fetchContextRuns(sessionId).then((answer) => {
      if (cancelled) return
      setLoading(false)
      setLoaded(true)
      if (answer === undefined) { setError(true); return }
      setError(false)
      setRuns(answer.runs)
    })
    return () => { cancelled = true }
  }, [sessionId])

  if (loaded && !error && runs.length === 0) return null
  return (
    <div className={css.wrap} data-context-runs-chip="">
      <button
        type="button"
        className={css.chip}
        aria-expanded={open}
        aria-label={t('chipLabel', { count: runs.length })}
        onClick={() => { setOpen(value => !value) }}
      >
        {t('title')}{runs.length > 0 ? ` · ${runs.length}` : ''}
      </button>
      {open && (
        <div className={css.popover} role="dialog">
          <ContextRunsList runs={runs} loading={loading} error={error} t={t} />
        </div>
      )}
    </div>
  )
}
