/**
 * Session-header subagent catalog action for root Sessions: the descendant
 * count and its dropdown at the start of the header actions band, exactly the
 * pre-merge Enpoi placement. Child Sessions render nothing here — their
 * breadcrumb switcher in the lineage slot owns the same navigation. The
 * upstream Session-panel subagents section is intentionally not registered so
 * only one surface shows the catalog.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconChevronDownOutlineRegular, IconRefreshOutlineRegular, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  CatalogTree, deriveCatalogs, levelPreparer,
  type Catalogs, type SubagentCatalogInjected, type SubagentCatalogSnapshot,
} from './SubagentCatalog.tsx'
import { NS } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import css from './SubagentCatalogAction.module.css'

/** Full props for the root-session catalog entry in the header actions band. */
export type SubagentCatalogActionProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<typeof NS>
  & InjectFace<SubagentCatalogInjected>

interface Position { top: number; left: number }

/**
 * Render the root-session descendant count with its catalog dropdown.
 * @param props - Session standard props, catalog actions, and translator.
 * @returns the count dropdown, or null on a child Session.
 */
export function SubagentCatalogAction(props: SubagentCatalogActionProps): React.ReactNode {
  const isChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
  if (isChild) return null
  // The keyed child owns its own state per Session; a session switch resets it.
  return <CatalogCount key={props.sessionId} {...props} />
}

/**
 * Count trigger and portaled catalog tree for one root Session.
 * @param props - Session standard props plus the catalog face and translator.
 * @returns the trigger and, while open, the tree popover.
 */
function CatalogCount({
  sessionId, useSessions, useSessionStatus, openChild, openChildAside, refreshProjection, prepareCatalog, t,
}: SubagentCatalogActionProps): React.ReactNode {
  const projections = useSessions(state => state.projectionsBySession)
  const summaries = useSessions(state => state.byId)
  const statuses = useSessionStatus(value => value)
  const catalogs = useMemo<Catalogs>(
    () => deriveCatalogs(projections, summaries, statuses),
    [projections, summaries, statuses],
  )
  const catalog: SubagentCatalogSnapshot | undefined = catalogs[sessionId]
  const entries = catalog?.entries ?? []
  const directCount = entries.length
  const runningCount = entries.filter(entry => entry.activity === 'running').length
  const prepared = useRef(false)
  const rootRef = useRef<HTMLSpanElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<Position>({ top: 0, left: 0 })

  const prepareLevel = useMemo(() => levelPreparer(prepareCatalog), [prepareCatalog])

  // Load the root level the first time the caller opens the popover.
  useEffect(() => {
    if (!open || prepared.current) return
    prepared.current = true
    prepareLevel(sessionId)
  }, [open, prepareLevel, sessionId])

  useEffect(() => {
    if (!open) return
    const place = (): void => {
      const anchor = triggerRef.current
      if (anchor === null) return
      const box = anchor.getBoundingClientRect()
      const menu = menuRef.current
      const width = menu?.offsetWidth ?? 0
      const height = menu?.offsetHeight ?? 0
      const left = width === 0
        ? box.left
        : Math.max(12, Math.min(box.left, window.innerWidth - 12 - width))
      const top = height === 0
        ? box.bottom + 6
        : Math.max(12, Math.min(box.bottom + 6, window.innerHeight - 12 - height))
      setPosition({ top, left })
    }
    place()
    const dismissOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node
        && !rootRef.current?.contains(event.target)
        && !menuRef.current?.contains(event.target)) setOpen(false)
    }
    const dismissKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
    }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('keydown', dismissKey)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('keydown', dismissKey)
    }
  }, [open])

  const countKey = runningCount > 0
    ? (runningCount === 1 ? 'action.running.one' : 'action.running.other')
    : (directCount === 1 ? 'action.count.one' : 'action.count.other')
  const countLabel = t(countKey, { count: runningCount > 0 ? runningCount : directCount })
  const unavailable = catalog !== undefined && catalog.state === 'ready' && directCount === 0
  const pending = catalog === undefined || (catalog.state === 'idle' && directCount === 0)

  return (
    <span ref={rootRef} className={css.root}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-haspopup="tree"
        aria-expanded={open}
        aria-label={countLabel}
        data-subagent-catalog-action
        onClick={() => { setOpen(current => !current) }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return
          event.preventDefault()
          setOpen(true)
        }}
      >
        {runningCount > 0 ? <StateDot state="ongoing" className={css.dot} /> : null}
        <span className={css.count}>{countLabel}</span>
        <IconChevronDownOutlineRegular size={12} className={open ? css.chevronOpen : undefined} />
      </button>
      {open && createPortal(
        <div ref={menuRef} className={css.menu} style={{ top: position.top, left: position.left }}>
          {unavailable && (
            <div className={css.unavailable} role="status">
              <span>{t('catalog.unavailable')}</span>
              <button
                type="button"
                className={css.retry}
                onClick={() => { refreshProjection(sessionId) }}
              >
                <IconRefreshOutlineRegular size={12} />
                {t('retry')}
              </button>
            </div>
          )}
          <div className={css.body}>
            {pending
              ? <span className={css.empty}>{t('loading.label')}</span>
              : (
                <CatalogTree
                  rootSessionId={sessionId}
                  catalogs={catalogs}
                  catalog={catalog ?? { entries: [], state: 'idle', error: null }}
                  summaries={summaries}
                  openChild={openChild}
                  openChildAside={openChildAside}
                  prepareLevel={prepareLevel}
                  onOpened={() => { setOpen(false) }}
                  focusFirst
                  t={t}
                />
              )}
          </div>
        </div>,
        document.body,
      )}
    </span>
  )
}
