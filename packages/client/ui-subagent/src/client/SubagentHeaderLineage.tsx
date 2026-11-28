/** Breadcrumb switcher for subagent Sessions: the current title opens its siblings' tree. */
import {
  useMemo, useEffect, useId, useRef, useState,
  type MouseEvent, type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { SessionProjectionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  hitBlockTargetClass, IconRefreshOutlineRegular, MenuSurface,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from './locales.ts'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  CatalogTree, deriveCatalogs, entryName, levelPreparer, treeItems, type SubagentCatalogInjected, type SubagentCatalogSnapshot,
} from './SubagentCatalog.tsx'
import css from './SubagentCatalog.module.css'

export type { SubagentCatalogInjected } from './SubagentCatalog.tsx'

/** Full props for the session-header lineage renderer. */
export type SubagentHeaderLineageProps =
  PropsRuntime<'conversation.session.header.lineage'> & InjectFace<SubagentCatalogInjected> & PropsLocale<typeof NS>

function SubagentSwitcherIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M5.99951 12.7L8.95546 14.9478C9.40011 15.2859 9.62244 15.455 9.87526 15.488C9.95774 15.4988 10.0413 15.4988 10.1238 15.488C10.3766 15.455 10.5989 15.2859 11.0436 14.9478L13.9995 12.7"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M13.9995 7.7417L11.0436 5.49387C10.5989 5.15574 10.3766 4.98668 10.1238 4.95362C10.0413 4.94283 9.95775 4.94283 9.87527 4.95362C9.62245 4.98668 9.40012 5.15574 8.95547 5.49387L5.99952 7.7417"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </svg>
  )
}


interface SwitcherProps extends InjectFace<SubagentCatalogInjected> {
  /** Parent Session whose direct catalog roots the tree. */
  rootSessionId: SessionId
  /** Selected descendant highlighted in the tree. */
  currentSessionId: SessionId
  /** Visible title included in the switcher's hover target. */
  displayTitle: string
  /** Optional ancestor navigation when the combined title is clicked. */
  openTitle?: () => void
  useSessions: SubagentHeaderLineageProps['useSessions']
  useSessionStatus: SubagentHeaderLineageProps['useSessionStatus']
  t: TranslateNS<typeof NS>
}

/**
 * Title-and-chevron dropdown over the parent's subagent tree. Hover opens it
 * after 150ms and leaving both surfaces closes it after 120ms; a click pins it
 * until an outside press or Escape. With `openTitle`, a fine-pointer click
 * navigates to the ancestor instead while a touch tap toggles the switcher.
 * Hovering reads nothing; a pinning click or ArrowDown prepares the parent's level.
 * @param props - tree root, current Session, title, Session hooks, actions, and copy.
 * @returns the switcher.
 */
function Switcher({
  rootSessionId, currentSessionId, displayTitle, openTitle,
  useSessions, useSessionStatus, openChild, openChildAside, refreshProjection, prepareCatalog, t,
}: SwitcherProps) {
  const projections = useSessions(state => state.projectionsBySession)
  const summaries = useSessions(state => state.byId)
  const statuses = useSessionStatus(value => value)
  const catalogs = useMemo(() => deriveCatalogs(projections, summaries, statuses), [projections, summaries, statuses])
  const rawCatalog = catalogs[rootSessionId]
  const catalog: SubagentCatalogSnapshot = rawCatalog ?? { entries: [], state: 'idle', error: null }
  const prepareLevel = levelPreparer(prepareCatalog)
  const [open, setOpen] = useState<'closed' | 'hover' | 'pinned' | 'keyboard'>('closed')
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const anchorName = `--dsh-subagents-${useId().replaceAll(':', '')}`
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // Coarse-pointer devices must not trigger hover open/close from compatibility
  // mouse events, and tapping an ancestor switcher opens the menu instead of navigating.
  const pointerKind = useRef<'mouse' | 'touch'>(
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
      ? 'touch' : 'mouse',
  )
  const notePointer = (event: ReactPointerEvent<HTMLElement>): void => {
    pointerKind.current = event.pointerType === 'touch' || event.pointerType === 'pen' ? 'touch' : 'mouse'
  }
  const fineHover = (pointerType?: string): boolean => {
    if (pointerType === 'touch' || pointerType === 'pen') return false
    return pointerKind.current === 'mouse'
      && !(typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  }
  const touchActivation = (event: MouseEvent<HTMLButtonElement>): boolean =>
    event.detail !== 0 && pointerKind.current === 'touch'

  // Retain the last non-empty catalog while a refresh transiently empties it;
  // a settled empty read still shows the unavailable banner with retry.
  const lastEntries = useRef<SubagentCatalogSnapshot['entries']>([])
  const lastEntriesRoot = useRef<SessionId | undefined>(undefined)
  useEffect(() => {
    if (lastEntriesRoot.current !== rootSessionId) {
      lastEntriesRoot.current = rootSessionId
      lastEntries.current = []
    }
    if (rawCatalog !== undefined && rawCatalog.entries.length > 0) lastEntries.current = rawCatalog.entries
  }, [rawCatalog, rootSessionId])
  const retainedEntries = lastEntriesRoot.current === rootSessionId ? lastEntries.current : []
  const staleEmpty = rawCatalog !== undefined
    && rawCatalog.entries.length === 0
    && (rawCatalog.state === 'idle' || rawCatalog.state === 'loading')
    && retainedEntries.length > 0
  const shownCatalog: SubagentCatalogSnapshot = staleEmpty
    ? { ...catalog, entries: retainedEntries }
    : catalog
  const emptySettled = rawCatalog !== undefined
    && rawCatalog.entries.length === 0
    && rawCatalog.state === 'ready'
  const unavailable = staleEmpty || emptySettled

  const currentEntry = shownCatalog.entries.find(entry => entry.id === currentSessionId)
  const title = currentEntry !== undefined ? currentEntry.label || entryName(currentEntry) : displayTitle
  const shown = open !== 'closed'

  const cancelHover = (): void => {
    clearTimeout(hoverTimer.current)
    hoverTimer.current = undefined
  }
  const close = (restoreFocus = false): void => {
    cancelHover()
    setOpen('closed')
    if (restoreFocus) queueMicrotask(() => { triggerRef.current?.focus() })
  }

  useEffect(() => {
    if (!shown) return
    const closeOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target) && !menuRef.current?.contains(event.target)) close()
    }
    const dismiss = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close(menuRef.current?.contains(document.activeElement) === true)
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', dismiss)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', dismiss)
    }
  }, [shown])
  useEffect(() => cancelHover, [])

  const hoverIn = (pointerType: string): void => {
    if (!fineHover(pointerType)) return
    cancelHover()
    if (shown) return
    hoverTimer.current = setTimeout(() => { setOpen('hover') }, 150)
  }
  const hoverOut = (): void => {
    cancelHover()
    if (!fineHover() || open !== 'hover') return
    hoverTimer.current = setTimeout(() => { setOpen('closed') }, 120)
  }

  return (
    <div
      className={`${css.root} ${css.switcherRoot}`}
      ref={rootRef}
      data-subagent-action
      onPointerDown={notePointer}
      onPointerEnter={notePointer}
      onPointerLeave={hoverOut}
    >
      <button
        ref={triggerRef}
        style={{ anchorName }}
        type="button"
        className={`${css.switcherTrigger} ${openTitle !== undefined ? css.ancestorSwitcherTrigger : ''} ${hitBlockTargetClass}`}
        aria-haspopup="dialog"
        aria-expanded={shown}
        aria-label={t('switcher.aria', { title })}
        onPointerEnter={(event) => {
          notePointer(event)
          hoverIn(event.pointerType)
        }}
        onClick={(event) => {
          cancelHover()
          const touch = touchActivation(event)
          if (openTitle !== undefined && !touch) {
            close()
            openTitle()
            return
          }
          if (touch && shown) {
            close()
            return
          }
          setOpen('pinned')
          prepareLevel(rootSessionId)
          queueMicrotask(() => { menuRef.current?.focus() })
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return
          event.preventDefault()
          // The menu may have opened before its rows loaded, leaving focus here; the key then moves it into the menu.
          const menu = menuRef.current
          if (shown && menu !== null) {
            (treeItems(menu)[0] ?? menu).focus()
            return
          }
          setOpen('keyboard')
          prepareLevel(rootSessionId)
        }}
      >
        <span className={css.switcherTitle}>{title}</span>
        <SubagentSwitcherIcon />
      </button>
      {shown && createPortal((
        <MenuSurface
          ref={menuRef}
          className={css.menu}
          style={{ positionAnchor: anchorName }}
          role="dialog"
          tabIndex={-1}
          aria-label={t('tree.aria')}
          data-subagent-panel
          onKeyDown={(event) => {
            // A pinned menu takes focus itself; the tree handles keys once a row has focus.
            if (event.target !== event.currentTarget) return
            const items = treeItems(event.currentTarget)
            const row = event.key === 'ArrowDown' || event.key === 'Home' ? items[0]
              : event.key === 'ArrowUp' || event.key === 'End' ? items.at(-1) : undefined
            if (row === undefined) return
            event.preventDefault()
            row.focus()
          }}
          onPointerEnter={(event) => {
            notePointer(event)
            if (fineHover(event.pointerType)) cancelHover()
          }}
          onPointerLeave={hoverOut}
        >
          {unavailable && (
            <div className={css.unavailable} role="status">
              <span>{t('catalog.unavailable')}</span>
              <button
                type="button"
                className={`${css.refresh} ${hitBlockTargetClass}`}
                onClick={() => { refreshProjection(rootSessionId) }}
              >
                <IconRefreshOutlineRegular size={12} />
                {t('retry')}
              </button>
            </div>
          )}
          <div className={css.menuBody}>
            <CatalogTree
              rootSessionId={rootSessionId}
              currentSessionId={currentSessionId}
              catalog={shownCatalog}
              catalogs={catalogs}
              summaries={summaries}
              openChild={openChild}
              openChildAside={openChildAside}
              prepareLevel={prepareLevel}
              onOpened={() => { close() }}
              focusFirst={open === 'keyboard'}
              t={t}
            />
          </div>
        </MenuSurface>
      ), document.body)}
    </div>
  )
}

const PARENT_KEY_PREFIX = 'parent:'
const AMBIGUOUS_KEY_PREFIX = 'ambiguous:'

/**
 * Resolve one breadcrumb's parent as a value-stable key (a fresh object would
 * defeat the store hook's reference comparison): `root`, `parent:<id>`, or
 * `ambiguous:<id,id,...>` carrying the competing catalog claimants.
 */
function lineageParentKey(
  address: SubagentAddress | undefined,
  lineageSessionId: SessionId,
  state: {
    byId: Readonly<Record<SessionId, SessionSummary>>
    projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>
  },
): string {
  if (address?.childSessionId === lineageSessionId) return `${PARENT_KEY_PREFIX}${address.parentSessionId}`
  const row = state.byId[lineageSessionId]
  const listed = row?.origin === 'subagent' ? row.parentId : undefined
  if (listed !== undefined && listed !== lineageSessionId) return `${PARENT_KEY_PREFIX}${listed}`
  const claims: SessionId[] = []
  for (const [candidate, snapshot] of Object.entries(state.projectionsBySession)) {
    if (candidate === lineageSessionId) continue
    if (!snapshot.values.subagentCatalog?.some(entry => entry.id === lineageSessionId)) continue
    claims.push(candidate as SessionId)
  }
  if (claims.length === 0) return 'root'
  if (claims.length === 1) return `${PARENT_KEY_PREFIX}${claims[0]}`
  return `${AMBIGUOUS_KEY_PREFIX}${claims.sort().join(',')}`
}

/**
 * Visible bounded fallback for a breadcrumb whose parent cannot be resolved.
 * It never expands: the title stays readable, the ambiguity is named, and the
 * claimant catalogs can be re-read instead of the whole switcher vanishing.
 */
function LineageFallback({
  title, claimants, refreshProjection, t,
}: {
  title: string
  claimants: readonly SessionId[]
  refreshProjection: (parentSessionId: SessionId) => void
  t: TranslateNS<typeof NS>
}) {
  return (
    <span className={css.lineageFallback} role="status">
      <span className={css.lineageFallbackTitle}>{title}</span>
      <span className={css.lineageFallbackHint}>{t('lineage.ambiguous')}</span>
      <button
        type="button"
        className={`${css.lineageRetry} ${hitBlockTargetClass}`}
        onClick={() => {
          for (const claimant of claimants.slice(0, 4)) refreshProjection(claimant)
        }}
      >
        <IconRefreshOutlineRegular size={12} />
        {t('retry')}
      </button>
    </span>
  )
}

/**
 * Render one breadcrumb title together with its sibling switcher. The
 * Session's own subagents are listed by the Session panel section.
 * @param props - Breadcrumb title, session standard props, and catalog actions.
 * @returns A title-and-chevron sibling switcher, a bounded lineage fallback, or
 *   nothing on a root session.
 */
export function SubagentHeaderLineage({
  lineageSessionId, displayTitle, openTitle,
  useSessions, useSession, useSessionStatus, openChild, openChildAside, refreshProjection, prepareCatalog, t,
}: SubagentHeaderLineageProps) {
  const address = useSession(session => session.subagent?.address)
  const parentKey = useSessions(state => lineageParentKey(address, lineageSessionId, state))
  if (parentKey.startsWith(AMBIGUOUS_KEY_PREFIX)) {
    const claimants = parentKey.slice(AMBIGUOUS_KEY_PREFIX.length).split(',') as SessionId[]
    return (
      <LineageFallback
        title={displayTitle}
        claimants={claimants}
        refreshProjection={refreshProjection}
        t={t}
      />
    )
  }
  if (!parentKey.startsWith(PARENT_KEY_PREFIX)) return null
  const parentId = parentKey.slice(PARENT_KEY_PREFIX.length) as SessionId
  return (
    <Switcher
      key={`switcher:${lineageSessionId}`}
      rootSessionId={parentId}
      currentSessionId={lineageSessionId}
      displayTitle={displayTitle}
      {...openTitle === undefined ? {} : { openTitle }}
      useSessions={useSessions}
      useSessionStatus={useSessionStatus}
      openChild={openChild}
      openChildAside={openChildAside}
      refreshProjection={refreshProjection}
      prepareCatalog={prepareCatalog}
      t={t}
    />
  )
}
