/**
 * Session-header chip: the current session's context runs in a title-line
 * dropdown. Mirrors the right-sidebar section and scrolls the transcript to a
 * run's context card on click.
 *
 * The dropdown is portaled to `document.body` at fixed viewport coordinates.
 * The header's `titleCluster` clips its descendants (`overflow: clip`) for
 * truncation, so an in-place absolute menu exists in the DOM but paints
 * nowhere; the subagent and background-job dropdowns use the same portal.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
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

/** Minimum gap kept between the popover and the viewport edges. */
const VIEWPORT_MARGIN = 12

/** Render the chip and its run dropdown; hidden until at least one run exists. */
export function ContextRunsChip({ sessionId, t }: ContextRunsChipProps) {
  const [open, setOpen] = useState(false)
  const [runs, setRuns] = useState<readonly ContextRunView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  // Fixed viewport position for the portaled popover, anchored under the chip
  // and clamped inside the viewport.
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 })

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

  useDismissOnOutsidePointer(rootRef, open, setOpen, menuRef)

  // Place the portaled popover under the chip and keep it inside the
  // viewport. `position: fixed` coordinates are viewport-relative, so a scroll
  // of the conversation or the window re-places it.
  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const anchor = triggerRef.current
      const menu = menuRef.current
      if (anchor === null) return
      const box = anchor.getBoundingClientRect()
      const width = menu?.offsetWidth ?? 0
      const height = menu?.offsetHeight ?? 0
      const left = width === 0
        ? box.left
        : Math.max(
          VIEWPORT_MARGIN,
          Math.min(box.left, window.innerWidth - VIEWPORT_MARGIN - width),
        )
      const top = height === 0
        ? box.bottom + 6
        : Math.max(
          VIEWPORT_MARGIN,
          Math.min(box.bottom + 6, window.innerHeight - VIEWPORT_MARGIN - height),
        )
      setMenuPosition({ top, left })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])

  // The popover is portaled outside this root, so its key events never reach a
  // root-level handler; Escape is handled at the document while it is open.
  useEffect(() => {
    if (!open) return
    const closeOnEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => { document.removeEventListener('keydown', closeOnEscape) }
  }, [open])

  if (loaded && !error && runs.length === 0) return null
  return (
    <div ref={rootRef} className={css.wrap} data-context-runs-chip="">
      <button
        ref={triggerRef}
        type="button"
        className={css.chip}
        aria-expanded={open}
        aria-label={t('chipLabel', { count: runs.length })}
        onClick={() => { setOpen(value => !value) }}
      >
        {t('title')}{runs.length > 0 ? ` · ${runs.length}` : ''}
      </button>
      {open
        ? createPortal(
          <div
            ref={menuRef}
            className={css.popover}
            role="dialog"
            style={{ position: 'fixed', top: menuPosition.top, left: menuPosition.left }}
          >
            <ContextRunsList runs={runs} loading={loading} error={error} t={t} />
          </div>,
          document.body,
        )
        : null}
    </div>
  )
}
