/** Sidebar terminal screen and connection recovery. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  attachTerminalPaste, Button, IconChevronDownOutlineRegular, IconCloseFillRegular, IconPlusOutlineMedium,
  IconPlusOutlineRegular, PluginArtworkTerminal, terminalClipboardKey, Tooltip,
  type TerminalClipboardTarget,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TerminalViewState, TerminalView } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { TerminalBodyInjected } from './face.ts'
import type {} from './locales.ts'
import '@xterm/xterm/css/xterm.css'
import css from './terminal.module.css'
import { TerminalTheme } from './terminal-theme.ts'
import { observeTerminalCursor } from './terminal-cursor.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TerminalDockProps } from './dock-contract.ts'
import type { DockTab } from './dock.ts'
import dockCss from './TerminalDock.module.css'

/** Clamp a dock height into its range (shared with the store's own copy). */
function clampDockHeight(px: number, viewportHeight: number): number {
  return Math.min(Math.round(viewportHeight * 0.7), Math.max(120, Math.round(px)))
}

/** Standard sidebar owner share plus terminal model and localized copy. */
export type TerminalBodyProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'sidebarTerminal'> & InjectFace<TerminalBodyInjected>

/** Sidebar tab-strip chip status: the same running/connecting/ended vocabulary the dock uses. */
function chipStatus(state: TerminalViewState | undefined): string {
  if (state?.info?.state === 'exited') return 'exited'
  if (state?.issue !== undefined || state?.phase === 'failed') return 'error'
  if (state?.info?.state === 'running') return 'running'
  return 'connecting'
}

/** One chip of the terminal page's own tab strip; its own hook keeps its name and dot live. */
function TerminalChip({ terminalKey, active, useTerminal, t, onActivate, onClose }: {
  readonly terminalKey: string
  readonly active: boolean
  readonly useTerminal: TerminalBodyProps['useTerminal']
  readonly t: TerminalBodyProps['t']
  readonly onActivate: () => void
  readonly onClose: () => void
}): ReactNode {
  const title = useTerminal(terminalKey, state => state?.info?.title ?? state?.title) ?? t('title')
  const status = chipStatus(useTerminal(terminalKey))
  return (
    <div className={active ? `${dockCss.tab} ${dockCss.tabActive}` : dockCss.tab} data-enpoi-terminal-tab-row={terminalKey}>
      <button
        type="button"
        className={dockCss.tabPick}
        data-enpoi-terminal-tab={terminalKey}
        aria-pressed={active}
        onClick={onActivate}
      >
        <span className={dockCss.dot} data-status={status} aria-hidden="true" />
        <span className={dockCss.tabTitle}>{title}</span>
      </button>
      <button
        type="button"
        className={dockCss.tabClose}
        aria-label={t('dockClose', { title })}
        data-enpoi-terminal-close={terminalKey}
        onClick={onClose}
      >
        <IconCloseFillRegular size={12} />
      </button>
    </div>
  )
}

/**
 * enpoi: the terminal page's tab row. The rail presentation hides the docking
 * kit's strip, so the page owns the list, the close controls and the new control
 * exactly as the fork's terminal page did. Every chip is one sidebar terminal
 * occurrence in this Session.
 */
function TerminalTabs({ tabs, activeId, useTerminal, openTerminal, closeTerminal, activateTerminal, t }: {
  readonly tabs: readonly string[]
  readonly activeId: string
  readonly useTerminal: TerminalBodyProps['useTerminal']
  readonly openTerminal: TerminalBodyProps['openTerminal']
  readonly closeTerminal: TerminalBodyProps['closeTerminal']
  readonly activateTerminal: TerminalBodyProps['activateTerminal']
  readonly t: TerminalBodyProps['t']
}): ReactNode {
  return (
    <div className={css.tabs} data-enpoi-terminal-tabbar="panel">
      <div className={dockCss.tabList}>
        {tabs.map(terminalKey => (
          <TerminalChip
            key={terminalKey}
            terminalKey={terminalKey}
            active={terminalKey === activeId}
            useTerminal={useTerminal}
            t={t}
            onActivate={() => { activateTerminal(terminalKey) }}
            onClose={() => { closeTerminal(terminalKey) }}
          />
        ))}
      </div>
      <Tooltip label={t('newTab')} side="bottom" delayMs={400}>
        <button
          type="button"
          className={dockCss.iconButton}
          aria-label={t('newTab')}
          data-enpoi-terminal-new="panel"
          onClick={openTerminal}
        >
          <IconPlusOutlineMedium size={14} />
        </button>
      </Tooltip>
    </div>
  )
}

/**
 * Render the retained terminal with the application theme.
 * @param props - sidebar occurrence, model lookup, tab list and translated copy.
 * @returns the terminal tab strip, the screen and any pending or exceptional state.
 */
export function TerminalBody({ useTabInfo, useTerminal, useTerminalTabs, useTheme, view, openTerminal, closeTerminal, activateTerminal, t }: TerminalBodyProps): ReactNode {
  const { tab } = useTabInfo()
  const theme = useTheme(value => value)
  const tabs = useTerminalTabs(list => list)
  const model = view(tab.id)
  const state = useTerminal(tab.id)
  useEffect(() => model.mount(), [model])
  if (state === undefined) return null
  const newTerminal = <Button variant="primary" size={state.issue === 'missingTerminal' ? 'md' : 'sm'}
    icon={<span className={css.actionIcon} aria-hidden="true"><IconPlusOutlineRegular /></span>}
    onClick={() => { tab.actions.openTab('terminal', { replaceTab: true }) }}>
    {t('new')}
  </Button>
  const strip = <TerminalTabs
    tabs={tabs}
    activeId={tab.id}
    useTerminal={useTerminal}
    openTerminal={openTerminal}
    closeTerminal={closeTerminal}
    activateTerminal={activateTerminal}
    t={t}
  />
  if (state.issue === 'missingTerminal') return <section className={css.root} data-sidebar-terminal>
    {strip}
    <div className={css.empty}>
      <svg width="36" height="36" viewBox="0 0 28 28" fill="none" aria-hidden="true">
        <rect x="3" y="5" width="22" height="19" rx="3" fill="#17191d" />
        <path d="m8 10 4 4-4 4M15 18h5" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <p className={css.emptyMessage} role="alert">{t('missingTerminal')}</p>
      {newTerminal}
    </div>
  </section>
  const error = state.phase === 'disconnected' ? undefined : state.issue === undefined ? state.error ?? state.info?.error : t(state.issue)
  let status: string | undefined
  if (state.phase === 'idle' || state.phase === 'loading') status = t('loading')
  else if (state.phase === 'creating' || state.phase === 'connecting' || state.phase === 'disconnected') status = t(state.phase)
  else if (state.info?.state === 'exited') status = t('exited', { code: String(state.info.exitCode ?? '—') })
  else if (state.info?.state === 'failed') status = t('unavailable')
  else if (state.phase === 'closed') status = t('closed')
  const ended = state.info?.state === 'exited' || state.phase === 'closed'
  const retry = !ended && (state.phase === 'failed' || state.phase === 'disconnected')
  const readOnly = state.phase === 'connected' && state.info?.state === 'running' && !state.writable
  return (
    <section className={css.root} data-sidebar-terminal>
      {strip}
      {(status !== undefined || retry || readOnly) && <div className={css.status} role="status">
        {status}
        {readOnly && <>{t('readonly')} <Button variant="outline" size="sm" onClick={() => { model.connect() }}>{t('control')}</Button></>}
        {retry && (state.info === undefined
          ? <Button variant="outline" size="sm" onClick={() => { void model.refresh() }}>{t(state.phase === 'disconnected' ? 'reconnect' : 'retry')}</Button>
          : <Button variant="outline" size="sm" onClick={() => { model.connect() }}>{t('reconnect')}</Button>)}
        {ended && newTerminal}
      </div>}
      {state.info !== undefined && <TerminalScreen state={state} model={model} visible={tab.visible} label={t('title')} theme={theme} />}
      {error !== undefined && <p className={css.error} role="alert">{t('failed', { message: error })}</p>}
    </section>
  )
}

/**
 * xterm.js reports the person's input and terminal-protocol replies through the same data event, so input that
 * follows a person's gesture within this window counts as typed; IME commits arrive in a later task. Scrolling is
 * not a gesture: xterm turns the wheel into arrow keys on the alternate screen, and reading must not take over.
 */
const TYPED_INPUT_WINDOW_MS = 250
const INPUT_GESTURES = ['keydown', 'beforeinput', 'paste', 'compositionend', 'drop', 'mousedown', 'touchstart'] as const
/** Focus-in and focus-out reports (DECSET 1004) that xterm.js sends when a click focuses the screen. */
const FOCUS_REPORTS = new Set(['\x1b[I', '\x1b[O'])

/** Props of the mounted xterm screen, shared by the sidebar tab and the bottom dock. */
export interface TerminalScreenProps {
  readonly state: TerminalViewState
  readonly model: TerminalView
  readonly visible: boolean
  readonly label: string
  readonly theme: ThemeSnapshot
}

/* oxlint-disable typescript/no-non-null-assertion -- React sets the DOM ref, then these effects initialize and use the emulator. */
/** The xterm screen used by every terminal surface of the package. */
export function TerminalScreen({ state, model, visible, label, theme }: TerminalScreenProps): ReactNode {
  const element = useRef<HTMLDivElement>(null)
  const terminal = useRef<Terminal>()
  const fit = useRef<FitAddon>()
  const colors = useRef<TerminalTheme>()
  const lastRevision = useRef(0)
  const fontFamily = terminalFontFamily(theme.fontFamilies.terminal)
  const fontSize = theme.fontSizes.terminal
  const current = useRef({ state, visible, fontFamily, fontSize })
  current.current = { state, visible, fontFamily, fontSize }

  useLayoutEffect(() => {
    const node = element.current!
    // enpoi: the fork's look — a transparent emulator over the surface fill and
    // xterm's stock translucent selection. The contrast floor stays: the merged
    // product follows a light scheme too, where stock bright ANSI would vanish.
    const xterm = new Terminal({
      minimumContrastRatio: 4.5, allowTransparency: true, cursorBlink: true,
      fontSize: current.current.fontSize, fontFamily: current.current.fontFamily,
      scrollback: current.current.state.environment?.scrollback ?? 0,
      theme: { background: 'rgba(0, 0, 0, 0)' },
    })
    const addon = new FitAddon()
    xterm.loadAddon(addon)
    xterm.open(node)
    const clipboard: TerminalClipboardTarget = {
      hasSelection: () => xterm.hasSelection(),
      selection: () => xterm.getSelection(),
      paste: (text) => { xterm.paste(text) },
      selectAll: () => { xterm.selectAll() },
      clear: () => { xterm.clear() },
    }
    xterm.attachCustomKeyEventHandler(event => terminalClipboardKey(event, clipboard))
    const palette = new TerminalTheme(xterm)
    colors.current = palette
    const cursor = observeTerminalCursor(xterm, node, () => palette.cursor)
    xterm.textarea?.setAttribute('aria-label', label)
    terminal.current = xterm
    fit.current = addon
    lastRevision.current = 0
    let gestureAt = Number.NEGATIVE_INFINITY
    const gesture = (): void => { gestureAt = performance.now() }
    for (const type of INPUT_GESTURES) node.addEventListener(type, gesture, { capture: true, passive: true })
    // Attach the clipboard paste first-run gesture after the listeners above:
    // its handler stops immediate propagation, so a later handler on this node
    // would never mark the paste as a person gesture.
    const detachClipboard = attachTerminalPaste(node, clipboard)
    const input = xterm.onData((data) => {
      model.write(data, performance.now() - gestureAt < TYPED_INPUT_WINDOW_MS && !FOCUS_REPORTS.has(data))
    })
    const measure = (): void => {
      if (!current.current.visible || !current.current.state.writable || node.clientWidth === 0 || node.clientHeight === 0) return
      fitScreen(xterm, addon, current.current.state, model)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => {
      observer.disconnect()
      for (const type of INPUT_GESTURES) node.removeEventListener(type, gesture, { capture: true })
      input.dispose()
      detachClipboard()
      cursor.dispose()
      palette.dispose()
      xterm.dispose()
      terminal.current = undefined
      fit.current = undefined
    }
  }, [model])

  useLayoutEffect(() => {
    const style = getComputedStyle(element.current!)
    colors.current!.update(style.backgroundColor, style.color)
  }, [theme, model])

  useLayoutEffect(() => {
    const xterm = terminal.current!
    if (xterm.options.fontFamily === fontFamily && xterm.options.fontSize === fontSize) return
    // xterm remeasures cells on option change; refit so the Host grid follows the new cell size.
    xterm.options.fontFamily = fontFamily
    xterm.options.fontSize = fontSize
    const { state: live, visible: shown } = current.current
    if (shown && live.writable && element.current!.clientWidth && element.current!.clientHeight) {
      fitScreen(xterm, fit.current!, live, model)
    }
  }, [fontFamily, fontSize, model])

  useLayoutEffect(() => {
    const xterm = terminal.current!
    const render = state.render
    if (render === undefined || render.revision <= lastRevision.current) return
    lastRevision.current = render.revision
    if (render.frame.type === 'snapshot') {
      xterm.reset()
      xterm.resize(render.frame.info.cols, render.frame.info.rows)
    }
    xterm.write(render.frame.type === 'snapshot' ? render.frame.screen : render.frame.data, () => { model.acknowledge(render.revision) })
  }, [state.render, model])

  useLayoutEffect(() => {
    const xterm = terminal.current!
    xterm.options.disableStdin = !state.writable
    if (visible && state.writable && element.current?.clientWidth && element.current.clientHeight) {
      fitScreen(xterm, fit.current!, state, model)
    } else if (state.info !== undefined && !state.writable) xterm.resize(state.info.cols, state.info.rows)
  }, [visible, state.writable, state.info?.cols, state.info?.rows, model])
  useEffect(() => {
    terminal.current!.textarea?.setAttribute('aria-label', label)
  }, [label])
  useEffect(() => { if (visible && state.writable) terminal.current!.focus() }, [visible, state.writable])
  return <div className={css.screen} ref={element} />
}
/* oxlint-enable typescript/no-non-null-assertion */

/** Built-in terminal stack placed after the user's normalized list. */
const TERMINAL_FONT_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

function terminalFontFamily(list: string): string {
  return list === '' ? TERMINAL_FONT_STACK : `${list}, ${TERMINAL_FONT_STACK}`
}

function fitScreen(xterm: Terminal, fit: FitAddon, state: TerminalViewState, model: TerminalView): void {
  const dimensions = fit.proposeDimensions()
  const environment = state.environment
  if (dimensions === undefined || environment === undefined) return
  const cols = Math.min(dimensions.cols, environment.maxCols)
  const rows = Math.min(dimensions.rows, environment.maxRows)
  if (cols < 2 || rows < 1) return
  xterm.resize(cols, rows)
  model.resize(cols, rows)
}


// enpoi: the bottom dock shares this lazy xterm chunk with the sidebar tab.
/** Empty selection kept reference-stable so a selector never re-renders the dock. */
const EMPTY_TABS: readonly DockTab[] = []

/**
 * Closing-ride settle delay in ms: the stylesheet's slow transition plus a
 * frame of slack, so the dock stays mounted until its slide-out has finished.
 */
const DOCK_RIDE_MS = 360

/** Body marker the dock's handle sets while dragging. */
const DOCK_RESIZE_MARKER = 'data-enpoi-bottom-dock-resizing'

/** One tab chip; per-occurrence hook so its status dot is live. */
function DockTabChip({ sessionId, tab, active, t, onActivate, onClose, useDockTerminal }: {
  sessionId: SessionId
  tab: DockTab
  active: boolean
  t: TerminalDockProps['t']
  onActivate: () => void
  onClose: () => void
  useDockTerminal: TerminalDockProps['useDockTerminal']
}): ReactNode {
  const state = useDockTerminal(`${sessionId}\u0000${tab.key}`)
  const status = state?.info?.state === 'exited' ? 'exited'
    : state?.issue !== undefined || state?.phase === 'failed' ? 'error'
      : state?.info?.state === 'running' ? 'running'
        : 'connecting'
  return (
    <div className={active ? `${dockCss.tab} ${dockCss.tabActive}` : dockCss.tab} data-enpoi-terminal-tab-row={tab.key}>
      <button
        type="button"
        className={dockCss.tabPick}
        data-enpoi-terminal-tab={tab.key}
        aria-pressed={active}
        onClick={onActivate}
      >
        <span className={dockCss.dot} data-status={status} aria-hidden="true" />
        <span className={dockCss.tabTitle}>{state?.info?.title ?? tab.title}</span>
      </button>
      <button
        type="button"
        className={dockCss.tabClose}
        aria-label={t('dockClose', { title: state?.info?.title ?? tab.title })}
        data-enpoi-terminal-close={tab.key}
        onClick={onClose}
      >
        <IconCloseFillRegular size={12} />
      </button>
    </div>
  )
}

/** The active occurrence's screen, status line and recovery controls. */
function DockScreen({ state, model, visible, theme, t }: {
  state: TerminalViewState | undefined
  model: TerminalView | undefined
  visible: boolean
  theme: ThemeSnapshot
  t: TerminalDockProps['t']
}): ReactNode {
  useEffect(() => {
    if (model === undefined) return undefined
    return model.mount()
  }, [model])
  if (model === undefined || state === undefined) {
    return <div className={dockCss.empty} data-enpoi-bottom-terminal-empty><p>{t('dockEmpty')}</p></div>
  }
  if (state.issue === 'missingTerminal') {
    return <div className={dockCss.empty} data-enpoi-bottom-terminal-empty><p>{t('missingTerminal')}</p></div>
  }
  const error = state.phase === 'disconnected' ? undefined : state.issue === undefined ? state.error ?? state.info?.error : t(state.issue)
  let status: string | undefined
  if (state.phase === 'idle' || state.phase === 'loading') status = t('loading')
  else if (state.phase === 'creating' || state.phase === 'connecting' || state.phase === 'disconnected') status = t(state.phase)
  else if (state.info?.state === 'exited') status = t('exited', { code: String(state.info.exitCode ?? '—') })
  else if (state.info?.state === 'failed') status = t('unavailable')
  else if (state.phase === 'closed') status = t('closed')
  const retry = state.phase === 'failed' || state.phase === 'disconnected'
  return (
    <div className={dockCss.body} data-enpoi-bottom-terminal-body>
      {(status !== undefined || retry) && <div className={dockCss.status} role="status">
        {status}
        {retry && <button type="button" className={dockCss.newButton} onClick={() => { model.connect() }}>{t('reconnect')}</button>}
      </div>}
      {state.info !== undefined && (
        <TerminalScreen state={state} model={model} visible={visible} label={t('title')} theme={theme} />
      )}
      {error !== undefined && <p className={dockCss.error} role="alert">{t('failed', { message: error })}</p>}
    </div>
  )
}

/**
 * The bottom dock: terminals only, collapsed or sized by its top edge.
 * @param props - framework shares and the dock inject face.
 * @returns the dock, or nothing before a Session exists.
 */
export function TerminalDock({
  useSessions, useDock, useTheme, view, useDockTerminal, openTab, closeTab, activateTab, toggleDock, setDockHeight, t,
}: TerminalDockProps): ReactNode {
  const dock = useDock(value => value)
  const theme = useTheme(value => value)
  const sessionId = useSessions(state => state?.ids?.[0] ?? Object.keys(state?.byId ?? {})[0]) as SessionId | undefined
  const session = sessionId === undefined ? undefined : dock.bySession[sessionId]
  const tabs = session?.tabs ?? EMPTY_TABS
  const active = tabs.find(tab => tab.key === session?.active) ?? tabs[0]
  const modelKey = sessionId === undefined || active === undefined ? '' : `${sessionId}\u0000${active.key}`
  const state = useDockTerminal(modelKey)
  const model = active === undefined ? undefined : view(modelKey)

  const [preview, setPreview] = useState<number | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<{ pointerId: number; startY: number; startHeight: number; height: number } | undefined>(undefined)
  const height = preview ?? dock.height

  // Opening the dock spawns its first shell when it hosts none; the guard
  // keeps React's double-invoked mount effect from opening two.
  const spawned = useRef(false)
  useEffect(() => {
    if (!dock.open || sessionId === undefined || spawned.current) return
    if (tabs.length > 0) return
    spawned.current = true
    openTab(sessionId)
  }, [dock.open, openTab, sessionId, tabs.length])

  // The dock rides in and out on the same slow curve the conversation column's
  // margin uses. The element stays mounted for the closing ride.
  const [closing, setClosing] = useState(false)
  const previousOpen = useRef(dock.open)
  const justClosed = !dock.open && previousOpen.current
  previousOpen.current = dock.open
  if (justClosed && !closing) setClosing(true)
  if (dock.open && closing) setClosing(false)
  useEffect(() => {
    if (!closing) return undefined
    const timer = window.setTimeout(() => { setClosing(false) }, DOCK_RIDE_MS)
    return () => { window.clearTimeout(timer) }
  }, [closing])
  const visible = dock.open || closing

  useEffect(() => {
    if (!visible) return undefined
    document.body.setAttribute('data-enpoi-bottom-dock-open', '')
    document.documentElement.style.setProperty('--enpoi-bottom-dock-height', `${dock.open ? height : 0}px`)
    return () => {
      document.body.removeAttribute('data-enpoi-bottom-dock-open')
      document.documentElement.style.removeProperty('--enpoi-bottom-dock-height')
    }
  }, [visible, dock.open, height])

  useEffect(() => {
    if (!dragging) {
      document.body.removeAttribute(DOCK_RESIZE_MARKER)
      return undefined
    }
    document.body.setAttribute(DOCK_RESIZE_MARKER, '')
    return () => { document.body.removeAttribute(DOCK_RESIZE_MARKER) }
  }, [dragging])

  if (sessionId === undefined) return null

  return (
    <div
      className={dockCss.dock}
      style={{ height }}
      data-enpoi-bottom-dock
      data-enpoi-terminal-dock
      data-enpoi-bottom-dock-open={dock.open || undefined}
      data-session={sessionId}
    >
      <div
        className={dockCss.dockHandle}
        data-enpoi-bottom-dock-handle
        data-dragging={dragging || undefined}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { pointerId: event.pointerId, startY: event.clientY, startHeight: height, height }
          setDragging(true)
        }}
        onPointerMove={(event) => {
          const held = drag.current
          if (held === undefined || held.pointerId !== event.pointerId) return
          held.height = clampDockHeight(held.startHeight - (event.clientY - held.startY), window.innerHeight)
          setPreview(held.height)
        }}
        onPointerUp={(event) => {
          const held = drag.current
          if (held === undefined || held.pointerId !== event.pointerId) return
          drag.current = undefined
          setDragging(false)
          setPreview(undefined)
          setDockHeight(held.height)
        }}
        onPointerCancel={() => {
          drag.current = undefined
          setDragging(false)
          setPreview(undefined)
        }}
      />
      <div className={dockCss.dockBar}>
        <span className={dockCss.dockBarTitle}>
          <PluginArtworkTerminal size={14} />
          {t('title')}
        </span>
        <div className={dockCss.tabBar} data-enpoi-terminal-tabbar="bottom">
          <div className={dockCss.tabList}>
            {tabs.map(tab => <DockTabChip
              key={tab.key}
              sessionId={sessionId}
              tab={tab}
              active={tab.key === active?.key}
              t={t}
              useDockTerminal={useDockTerminal}
              onActivate={() => { activateTab(sessionId, tab.key) }}
              onClose={() => { closeTab(sessionId, tab.key) }}
            />)}
          </div>
          <Tooltip label={t('new')} side="bottom" delayMs={400}>
            <button
              type="button"
              className={dockCss.iconButton}
              aria-label={t('new')}
              data-enpoi-terminal-new="bottom"
              onClick={() => { openTab(sessionId) }}
            >
              <IconPlusOutlineMedium size={14} />
            </button>
          </Tooltip>
        </div>
        <Tooltip label={t('dockCollapse')} side="bottom" delayMs={400}>
          <button
            type="button"
            className={dockCss.iconButton}
            aria-label={t('dockCollapse')}
            data-enpoi-bottom-dock-collapse
            onClick={toggleDock}
          >
            <IconChevronDownOutlineRegular size={14} />
          </button>
        </Tooltip>
      </div>
      {/* The body only exists for the visible ride: a parked dock keeps its
          shell (so the reopen transition retargets instead of remounting) but
          must not keep a terminal mounted behind the frame. */}
      {visible && (
        <div className={dockCss.dockBody}>
          <DockScreen state={state} model={model} visible={dock.open} theme={theme} t={t} />
        </div>
      )}
    </div>
  )
}
