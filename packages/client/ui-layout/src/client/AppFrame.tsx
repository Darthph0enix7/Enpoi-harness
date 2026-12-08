/**
 * Shell frame, registered into the built-in 'root' slot (the web shell renders
 * only 'root'). Owns the grid tracks (sidebar | center | rightbar), the drag
 * handles (pointer capture + rAF throttle), the column solve (columns.ts), the
 * compact/desktop chrome choice, and the child-slot render decisions. The main
 * and rightbar slots stay in the same DOM position across a live layout-mode
 * switch so the conversation, composer, and right panel do not remount.
 *
 * The right column is a track, not a box: its occupant draws its panel anchored
 * to the frame's right edge at the resolved normal width, and the
 * track only decides whether the centre makes room for it. The occupant reports
 * shown/track/fullscreen through `ctx.layout`; fullscreen keeps the reported
 * track but hides the outer resize handle. Everything arrives through the framework
 * shares — zero cordis or framework imports, zero self-made hooks.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { DeviceSnapshot } from '@deepseek-ai/dsh-client-ui-primitives'
import { getLayoutModeRuntime, startLayoutModeRuntime, useLayoutMode } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  computeColumns, resolveRightbarWidth,
  SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_DRAWER_BREAKPOINT,
} from './columns.ts'
import { DocumentTitle } from './DocumentTitle.tsx'
import { MobileFrame } from './MobileFrame.tsx'
import { publishShellInsets } from './overlay-insets.ts'
import type { createLayoutStore } from './stores.ts'
import css from './AppFrame.module.css'
import mobileCss from './MobileFrame.module.css'

/** What the root entry injects beyond the framework shares. */
export interface AppFrameInjected {
  /**
   * The shared input-capability classifier and folded-landscape posture. The
   * frame follows `useLayoutMode` for compact/desktop, while `device` remains
   * the source for pointer and touch-target behavior.
   */
  readonly hooks: {
    readonly device: HostObservable<DeviceSnapshot>
    readonly foldedLandscape: HostObservable<boolean>
  }
  /** Dismiss the top registered surface through the shared stack. */
  readonly dismissBack: () => boolean
  /** Scope forwarded approval asks to the Sessions this page has open. */
  readonly subscribeAsks: (sessions: readonly string[]) => void
}

/** Full composed props: runtime, child slots, store, locale, and injected posture. */
export type AppFrameProps =
  & PropsRuntime<'root'>
  & PropsRenderSlots<
    'sidebar' | 'main' | 'rightbar' | 'shell.bottom' | 'shell.overlay' | 'shell.leading' | 'settings.surface'
    | 'shell.mobile.header' | 'shell.mobile.bar' | 'shell.mobile.more'
  >
  & PropsStore<ReturnType<typeof createLayoutStore>>
  & PropsLocale<'common'>
  & InjectFace<AppFrameInjected>

/**
 * The track marker only drops after no track-owned transition has run for this
 * long. A settle that landed between a spam toggle and its commit used to clear
 * the marker mid-retarget, and the browser's shortened reversal left the next
 * toggle without a transition rule (a snap). The grace also absorbs a toggle
 * whose effect cleanup has not run yet, and the generation check rejects a
 * settle a newer toggle superseded.
 */
const TRACK_SETTLE_GRACE_MS = 250

/** Subscribe to the main key without subscribing the column frame to each panel id. */
function MainPanel({ usePanelInfo, renderSlot }: Pick<PropsRuntime<'root'>, 'usePanelInfo'> & PropsRenderSlots<'main'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  return <div className={css.mainPanel} data-global-panel={panelId !== null || undefined}>
    {renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })}
  </div>
}

/**
 * One drag handle: pointer capture, rAF-throttled dx reports against the drag-start origin.
 * `side` keys the hover-reveal CSS to the owning column.
 */
function DragHandle(props: { side: 'sidebar' | 'rightbar'; left: number; onStart: () => void; onDrag: (dx: number) => void; onEnd: () => void }) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null)
  const callbacks = useRef({ onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd })
  callbacks.current = { onStart: props.onStart, onDrag: props.onDrag, onEnd: props.onEnd }

  const endDrag = useCallback(() => {
    const active = capture.current
    if (active === null) return
    capture.current = null
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    setDragging(false)
    callbacks.current.onEnd()
  }, [])
  useEffect(() => endDrag, [endDrag])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current !== null) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    capture.current = { element: e.currentTarget, id: e.pointerId }
    origin.current = e.clientX
    latest.current = e.clientX
    callbacks.current.onStart()
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    latest.current = e.clientX
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return
    callbacks.current.onDrag(e.clientX - origin.current)
    endDrag()
  }, [endDrag])
  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id === e.pointerId) endDrag()
  }, [endDrag])

  return (
    <div
      className={css.handle}
      style={{ left: props.left }}
      data-side={props.side}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    />
  )
}

/** The three-column frame (see module doc). */
export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  useFoldedLandscape,
  dismissBack,
  actions,
  renderSlot,
  t,
  subscribeAsks,
}: AppFrameProps) {
  const layoutInfo = useStore(state => state.layoutInfo)
  // The open (main-view-retained) Sessions are this page's ask scope. A page
  // with no open Session declares `all` so the global pending-ask badge keeps
  // working; with one or more open it receives only their asks.
  const openSessionIds = useSessions(state => Object.values(state.byId)
    .filter(session => (session.retainedBy.mainView ?? 0) > 0)
    .map(session => session.id)
    .sort()
    .join('\n'))
  useEffect(() => {
    subscribeAsks(openSessionIds === '' ? [] : openSessionIds.split('\n'))
  }, [openSessionIds, subscribeAsks])
  // A global main panel (Plugins, Automation, …) owns the whole centre: the
  // right column is a Session surface, so it must not reserve a track or draw
  // beneath a page that has no Session. The rightbar seat deliberately leaves
  // its last report in force while hidden; returning to a Session restores it.
  const globalPanel = usePanelInfo(info => info.activePanelId !== null)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const viewport = layoutInfo.viewportWidth
  const layoutMode = useLayoutMode()
  const compact = layoutMode === 'compact'
  const foldedLandscape = useFoldedLandscape(matches => matches)

  // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
  // The same frame is measured for both the width store and the shared layout
  // mode, so feature consumers never guess a viewport width of their own.
  useLayoutEffect(() => {
    const stopLayoutMode = startLayoutModeRuntime()
    const el = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return
    let raf: number | null = null
    let disposed = false
    const measure = () => {
      const width = el.getBoundingClientRect().width
      if (width > 0) {
        actions.setViewportWidth(width)
        getLayoutModeRuntime().setFrameWidth(width)
      }
    }
    measure()
    const observer = new ResizeObserver(() => {
      if (disposed) return
      raf ??= requestAnimationFrame(() => {
        raf = null
        measure()
      })
    })
    observer.observe(el)
    return () => {
      disposed = true
      observer.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
      stopLayoutMode()
    }
  }, [actions])

  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const drawer = !compact && viewport < SIDEBAR_DRAWER_BREAKPOINT && !windowsTitlebar
  const centeredSidebar = !compact && foldedLandscape && viewport >= SIDEBAR_DRAWER_BREAKPOINT
  const sidebarCollapsed = narrow ? !layoutInfo.narrowExpanded : layoutInfo.sidebar === 0
  const drawerOpen = drawer && !sidebarCollapsed
  // Entering drawer mode from a collapsed rail hides the backing immediately.
  const [sidebarTransition, setSidebarTransition] = useState({ drawer, collapsed: sidebarCollapsed, instant: true })
  if (sidebarTransition.drawer !== drawer || sidebarTransition.collapsed !== sidebarCollapsed) {
    setSidebarTransition({ drawer, collapsed: sidebarCollapsed, instant: drawer && sidebarCollapsed && sidebarTransition.collapsed })
  }
  const sidebarPreference = sidebarCollapsed
    ? 0
    : layoutInfo.sidebar === 0 ? SIDEBAR_DEFAULT : layoutInfo.sidebar
  // No stored preference means the shipped default: opening the panel never
  // records one, so a default we change later reaches operators who never dragged.
  const rightbarPreference = resolveRightbarWidth(layoutInfo.rightbar, viewport)
  // Desktop reopen controls occupy the frame's shell.leading seat (macOS) or
  // the Windows caption row; neither platform keeps an icon rail.
  const darwin = document.documentElement.dataset.platform === 'darwin'
  const collapsedWidth = drawer || darwin || windowsTitlebar ? 0 : SIDEBAR_COLLAPSED
  // Opening on a narrow frame collapses the left sidebar. Eligibility must
  // include that space before the occupant's first shown report arrives.
  const narrowSidebar = !globalPanel && !layoutInfo.rightbarShown && narrow
  const normal = computeColumns(
    viewport, narrowSidebar ? 0 : sidebarPreference, rightbarPreference, collapsedWidth, centeredSidebar,
  )
  const cols = computeColumns(
    viewport, drawer ? 0 : sidebarPreference,
    !globalPanel && layoutInfo.rightbarTrack ? rightbarPreference : 0, collapsedWidth, centeredSidebar,
  )
  const colsRef = useRef(cols)
  colsRef.current = cols
  const rightbarWidth = useRef(normal.rightbar)
  rightbarWidth.current = normal.rightbar

  // Publish the overlay-safe geometry on the root: overlay chips portal to
  // document.body, so they cannot inherit the frame's own variables. The left
  // inset is the sidebar column (its collapsed rail included); the right inset
  // is the right panel's viewport footprint even when it hangs over the centre
  // without a track. A fullscreen right panel owns the frame and marks the
  // root so every overlay chip hides instead of sitting over it.
  const overlayRightInset = globalPanel ? 0
    : layoutInfo.rightbarFullscreen ? viewport : layoutInfo.rightbarShown ? normal.rightbar : 0
  const overlayCovered = !globalPanel && layoutInfo.rightbarFullscreen
  useEffect(() => {
    if (compact) return undefined
    return publishShellInsets(document.documentElement, {
      left: cols.sidebar,
      right: overlayRightInset,
      bottom: '0px',
      covered: overlayCovered,
    })
  }, [compact, cols.sidebar, overlayRightInset, overlayCovered])

  // The drag base is the rendered width captured at drag start (grabbing a
  // concession-clamped panel must not jump back to the stored preference);
  // it stays frozen for the whole gesture so dx deltas do not compound.
  const sidebarBase = useRef(0)
  const rightbarBase = useRef(0)
  // Track-level transitions pause for the whole gesture: eased tracks would
  // detach the column edge from the pointer (AppFrame.module.css).
  const [dragging, setDragging] = useState(false)
  // Track easing is scoped to discrete open/close and fold changes. The marker
  // must be up in the same commit as the track change: an effect commit sets
  // it after the track already moved, and a layout read in between forces a
  // style recalc of the new track without the transition, so the tracks snap.
  // `animateTracks` therefore arms during render before child layout effects
  // measure the new column widths, while `useLayoutEffect` advances the settle
  // generation. Steady-state viewport updates stay instant (AppFrame.module.css),
  // and so does a toggle arriving together with a viewport change — that is the
  // responsive auto-collapse firing mid window-resize, where easing would
  // chase the live window edge. The counter restarts the settle window when a
  // re-toggle interrupts a running transition.
  const [animating, setAnimating] = useState(0)
  const trackToggle = `${sidebarCollapsed}:${layoutInfo.rightbarTrack}:${centeredSidebar}`
  const previousToggle = useRef(trackToggle)
  const previousViewport = useRef(viewport)
  // Arm the transition before child layout effects measure the new column widths.
  const animateTracks = !compact && previousViewport.current === viewport && (animating > 0 || previousToggle.current !== trackToggle)
  useLayoutEffect(() => {
    const viewportChanged = previousViewport.current !== viewport
    previousViewport.current = viewport
    if (viewportChanged) {
      previousToggle.current = trackToggle
      setAnimating(0)
      return
    }
    if (previousToggle.current === trackToggle) return
    previousToggle.current = trackToggle
    setAnimating(token => token + 1)
  }, [trackToggle, viewport])
  useEffect(() => {
    if (animating === 0) return
    const frame = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (frame === null) return
    // The marker may only drop when no track-owned transition has run for
    // TRACK_SETTLE_GRACE_MS. A toggle landing on a completed end restarts the
    // effect, and an end event of the replaced transition used to clear the
    // marker while the retargeted transition was still gliding — the retargeted
    // grid/padding then snap without their transition declarations while the
    // panel keeps moving. The 600 ms backstop covers reduced motion and covered
    // frames.
    const trackProperties = new Set(['grid-template-columns', 'padding-right', '--dsh-sidebar-track', '--dsh-rightbar-progress'])
    const stillRunning = () => {
      const centre = frame.querySelector('[data-main-column]')
      for (const element of [frame, centre]) {
        if (element === null || typeof element.getAnimations !== 'function') continue
        for (const animation of element.getAnimations()) {
          if (animation.playState !== 'running') continue
          const property = 'transitionProperty' in animation ? String(animation.transitionProperty) : undefined
          if (property === undefined || trackProperties.has(property)) return true
        }
      }
      return false
    }
    // The grace is a timer owned by this effect: the next toggle's cleanup
    // cancels it, and while transitions run the check re-arms, so the marker
    // can neither outlive a newer toggle nor drop inside the window between a
    // newer toggle's commit and its effect cleanup. `current === animating`
    // rejects a settle that still fires in that window.
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const settleIfDone = () => {
      settleTimer = null
      if (stillRunning()) { settleTimer = setTimeout(settleIfDone, TRACK_SETTLE_GRACE_MS); return }
      setAnimating(current => current === animating ? 0 : current)
    }
    const scheduleSettle = () => {
      if (settleTimer !== null) return
      settleTimer = setTimeout(settleIfDone, TRACK_SETTLE_GRACE_MS)
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target !== frame && event.target !== frame.querySelector('[data-main-column]')) return
      if (!trackProperties.has(event.propertyName)) return
      scheduleSettle()
    }
    frame.addEventListener('transitionend', onTransitionEnd)
    const backstop = setTimeout(scheduleSettle, 600)
    return () => {
      frame.removeEventListener('transitionend', onTransitionEnd)
      clearTimeout(backstop)
      if (settleTimer !== null) clearTimeout(settleTimer)
    }
  }, [animating])
  const onDragEnd = useCallback(() => { setDragging(false) }, [])
  const onSidebarStart = useCallback(() => { sidebarBase.current = colsRef.current.sidebar; setDragging(true) }, [])
  const onSidebarDrag = useCallback((dx: number) => {
    actions.setSidebar(sidebarBase.current + dx)
  }, [actions])
  const onRightbarStart = useCallback(() => { rightbarBase.current = rightbarWidth.current; setDragging(true) }, [])
  const onRightbarDrag = useCallback((dx: number) => {
    actions.setRightbar(rightbarBase.current - dx)
  }, [actions])
  const productTitle = process.env.DSH_CLIENT_TITLE ?? t('brand.localBuild')
  const sidebarWidth = drawer
    ? Math.min(layoutInfo.sidebar || SIDEBAR_DEFAULT, Math.max(0, viewport - 48))
    : cols.sidebar
  const sidebar = useMemo(() => (compact ? null : renderSlot('sidebar', {
    collapsed: sidebarCollapsed,
    width: sidebarWidth,
    drawer,
  })), [renderSlot, compact, sidebarCollapsed, sidebarWidth, drawer])
  const main = useMemo(() => (
    <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />
  ), [usePanelInfo, renderSlot])
  const bottom = useMemo(() => (compact ? null : renderSlot('shell.bottom', {})), [renderSlot, compact])
  const overlays = useMemo(() => (compact ? null : renderSlot('shell.overlay', {})), [renderSlot, compact])
  const settingsSurface = useMemo(() => renderSlot('settings.surface', {}), [renderSlot])
  // The leading seat serves drawers and fully hidden macOS sidebars.
  // Windows native captions keep their controls in the caption row instead.
  // AppFrame.module.css reserves clearance for the seat's rendered controls.
  const leading = useMemo(() => (compact ? null : renderSlot('shell.leading', {})), [renderSlot, compact])
  const leadingMounted = !compact && (drawer || (darwin && sidebarCollapsed))

  // One animated value per side: the registered track variables are what the
  // frame transitions, and the grid, the centre's rail reservation
  // (ui-sidebar-right), the right panel's slide and the terminal dock all read
  // them. The right track is the width target scaled by the eased progress, so
  // a mid-ride target change (the crossed collapse, a window resize) moves
  // every consumer by the same amount.
  const frameStyle: CSSProperties & {
    '--dsh-sidebar-track': string
    '--dsh-rightbar-width': string
    '--dsh-rightbar-progress': number
  } = {
    ...(windowsTitlebar
      ? { '--dsh-windows-sidebar-width': `${cols.sidebar}px` } : {}),
    '--dsh-sidebar-track': `${cols.sidebar}px`,
    '--dsh-rightbar-width': `${normal.rightbar}px`,
    '--dsh-rightbar-progress': layoutInfo.rightbarTrack ? 1 : 0,
    gridTemplateColumns:
      'var(--dsh-sidebar-track) minmax(0, 1fr) calc(var(--dsh-rightbar-width) * var(--dsh-rightbar-progress))',
  }

  const rightbarOwner = compact
    ? { width: viewport, viewportWidth: viewport, canShow: true, mobile: true }
    : { width: normal.rightbar, viewportWidth: viewport, canShow: !globalPanel && normal.rightbar > 0, mobile: false }

  return (
    <div
      ref={frameRef}
      className={compact ? mobileCss.frame : css.frame}
      style={compact ? undefined : frameStyle}
      data-mobile-frame={compact ? '' : undefined}
      data-sidebar-collapsed={!compact && sidebarCollapsed ? true : undefined}
      data-sidebar-drawer={!compact && drawer ? true : undefined}
      data-sidebar-instant={!compact && drawer && sidebarCollapsed && sidebarTransition.instant ? true : undefined}
      data-rightbar-collapsed={!compact && cols.rightbar === 0 ? true : undefined}
      data-rightbar-fullscreen={!compact && layoutInfo.rightbarFullscreen ? true : undefined}
      data-rightbar-instant={!compact && layoutInfo.rightbarInstant ? true : undefined}
      data-dragging={!compact && dragging ? true : undefined}
      data-animating={animateTracks || undefined}
    >
      <DocumentTitle
        productTitle={productTitle}
        useSessions={useSessions}
        usePanelInfo={usePanelInfo}
      />
      {/* Stable settings host: rendered once at the frame root, outside the
          desktop sidebar / compact drawer swap. The sidebar keeps only the
          trigger; the dialog and mounted section survive layout-mode changes. */}
      {settingsSurface}
      {!compact && drawer && (
        <div className={css.drawerMask} data-sidebar-mask aria-hidden="true"
          onClick={drawerOpen ? () => { actions.toggleSidebar(false) } : undefined} />
      )}
      {!compact && (
        <div
          key="sidebar"
          className={css.sidebarCol}
          style={drawer ? { width: sidebarWidth } : undefined}
          {...(drawer && sidebarCollapsed ? { inert: '' } : {})}
        >
          {sidebar}
        </div>
      )}
      {compact && (
        <MobileFrame
          frameRef={frameRef}
          productTitle={productTitle}
          renderSlot={renderSlot}
          useSessions={useSessions}
          usePanelInfo={usePanelInfo}
          useStore={useStore}
          dismissBack={dismissBack}
          t={t}
          viewport={viewport}
        />
      )}
      <div
        key="main"
        className={compact ? mobileCss.content : css.centerCol}
        data-main-column=""
        data-mobile-content={compact ? '' : undefined}
        {...(!compact && drawerOpen ? { inert: '' } : {})}
      >
        {main}
      </div>
      {!globalPanel && (
        <div
          key="rightbar"
          className={compact ? mobileCss.rightbarHost : css.rightbarCol}
          data-rightbar-col={compact ? undefined : ''}
          {...(!compact && drawerOpen ? { inert: '' } : {})}
        >
          {renderSlot('rightbar', rightbarOwner)}
        </div>
      )}
      {!compact && (
        <div className={css.bottomRow} data-shell-bottom {...(drawerOpen ? { inert: '' } : {})}>
          {bottom}
        </div>
      )}
      {!compact && (
        <div className={css.overlayLayer} data-shell-overlay>
          {overlays}
        </div>
      )}
      {leadingMounted && (
        <div className={css.leadingSeat} data-shell-leading {...(drawerOpen ? { inert: '' } : {})}>
          {leading}
        </div>
      )}
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {!compact && !drawer && !centeredSidebar && !sidebarCollapsed && <DragHandle side="sidebar" left={cols.sidebar} onStart={onSidebarStart} onDrag={onSidebarDrag} onEnd={onDragEnd} />}
      {!compact && !globalPanel && layoutInfo.rightbarShown && !layoutInfo.rightbarFullscreen && normal.rightbar > 0 && (
        <DragHandle side="rightbar" left={viewport - normal.rightbar} onStart={onRightbarStart} onDrag={onRightbarDrag} onEnd={onDragEnd} />
      )}
    </div>
  )
}
