/**
 * The Sidebar's seat in the frame, and the panel it draws.
 *
 * The frame owns the right column's geometry; this package owns one content
 * tree at the column width or fixed across the viewport. A shown wide panel
 * retains its track in fullscreen, preserving the conversation width. The
 * compact shell passes mobile:true; a desktop push that cannot claim its
 * column falls back to the fullscreen overlay without changing manual mode.
 *
 * The panel stays mounted while collapsed, translated off the frame's right
 * edge, so opening and closing are one gesture in both presentations: a slide
 * from and to that edge. An item mounted by the opening, such as the first tab
 * of an empty column, starts at that edge, so it joins the slide. Normal
 * presentation moves the frame's tracks with the panel. A fullscreen opening
 * reserves its underlying track only after the panel covers the frame, without
 * animating those hidden columns.
 *
 * The editor pane and its divider live inside the panel box, as one flex row:
 * the pane keeps its preferred width, the seam its 5px divider, and the docked
 * surface fills the rest, so a panel slide carries the preview with it and a
 * frame drag resizes the one box the row splits. The tree keeps its minimum
 * when the box can supply it; a narrower normal box, and every fullscreen
 * panel, gives the preview the whole box as a single pane instead of widening
 * the outer column or letting the tree go negative. The pane keeps a
 * zero-width state to land on — it is mounted while the files page is lit (its
 * first open has a pane to grow from) or an editor tab exists (its close has
 * one to shrink to). A drag marks the body so the stylesheet can pause those
 * eased widths while the pointer writes them.
 *
 * The panel has one control, the presentation switch, riding the docking kit's
 * chrome seat at the end of the top-right pane's tab strip. The way to collapse
 * and the way back in are the rail's own lit icon — there is no header control
 * and no collapse control. Floating panels portal out because they must cross
 * the column and the conversation, and the kit already positions them in
 * viewport coordinates.
 *
 * Tab bodies do not live here. Each one is a registration under its type's kind,
 * dispatched through the keyed `sidebar.right.pane.tab` seat (and a live chip
 * title through `sidebar.right.pane.tab.title`), so a new tab type needs no edit
 * to this file. What a body receives beyond the record — navigation, lifetime
 * signal, actions — is read through the slot-owned useTabInfo hook. The Tab
 * domain follows each session's store commits, including sessions off screen.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import { IconChevronLeftOutlineRegular, Tooltip, useBackHandler } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '../contract/slots.ts'
import type { DockIntents, DockMode, DockSurfaceProps, FloatRect, TabId, TabRecord, TabRenderer } from '@deepseek-ai/dsh-client-ui-dockkit'
import { canSplit, dockPaneIds, DockLayout, findContentTab, findPaneContentTab, getPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { HalvesFit, LayoutState, PaneId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { GUIDE_KIND, isContentTab, pageAddress } from '../contract/seed.ts'
import { dockLabels } from '../labels.ts'
import { clampEditorWidth, EDITOR_WIDTH_MIN, resolveRailOpen } from '../rail.ts'
import type { SidebarRightRailState } from '../rail.ts'
import type { SidebarRightFlash, SidebarRightOpenTabOptions } from '../service.ts'
import type { SidebarRightRailItem, SidebarRightTabDefinition } from '../tab-registry.ts'
import type { createSidebarRightStore, SurfaceState } from '../stores.ts'
import { canCloseTab } from '../stores.ts'
import type { TabOccurrence } from '../tab-domain.ts'
import type { SidebarRightTabNavigation } from '../contract/slots.ts'
import type { TabHookContext } from '../tab-info.ts'
import { flashPane } from './flash.ts'
import { seatLeaveReports } from './leave-report.ts'
import css from './SidebarRight.module.css'

/** The store share the seat receives. */
type Store = PropsStore<ReturnType<typeof createSidebarRightStore>>

/** The child seats this component renders. */
type Children = PropsRenderSlots<'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title'>

/** What the panel reports to the frame: drawn or not, and whether it wants a track. */
export interface SidebarRightPresentation {
  /** Whether the panel is drawn at all. */
  readonly shown: boolean
  /** Whether the drawn panel wants the conversation to make room for it. */
  readonly track: boolean
  /** Whether the panel fills the viewport, independently of its retained track. */
  readonly fullscreen: boolean
}

/** What this package needs from its host beyond the framework shares. */
export interface SidebarRightInjected {
  /**
   * Report the panel's presentation to the frame.
   *
   * The frame sizes the track and places the resize handle; this only tells it
   * the composition of the facts this package owns, and is called whenever that
   * composition changes.
   */
  readonly syncPresentation: (presentation: SidebarRightPresentation) => void
  /**
   * Record this seat's room rule for `ctx.sidebarRight`'s splits, replacing its previous one.
   *
   * The docking kit measures its panes after it renders; the seat forwards each
   * reading, and the service applies it when it splits this seat's Session.
   * @param canSplitPane - whether two working halves of a docked pane would fit; unmeasured panes fit.
   */
  readonly measureRoom: (canSplitPane: (paneId: PaneId) => boolean) => void
  /**
   * Record whether the frame width this seat renders at presents an expanded panel fullscreen automatically.
   *
   * The fullscreen command reads the latest report: while it holds, the command
   * closes the panel instead of switching its recorded mode.
   * @param autoFullscreen - whether the frame is narrower than the automatic fullscreen width.
   */
  readonly reportAutoFullscreen: (autoFullscreen: boolean) => void
  /**
   * The navigation face's `openTab`, for the strip's add control: a new tab is
   * the guide opened by kind, through the same path as every other open.
   */
  readonly openTab: (kind: string, options?: SidebarRightOpenTabOptions) => void
  /** Split through the same controller as keyboard commands. */
  readonly splitPane: (paneId: PaneId) => void
  /** Toggle the dock panel using its current display mode. */
  readonly toggleFullscreen: () => void
  // enpoi: the icon rail's extension points.
  /**
   * Open the page a rail icon stands for, or collapse the panel when it is
   * already the shown kind. The rail's one gesture.
   */
  readonly selectKind: (kind: string) => void
  /** Record the editor pane's width after a drag. */
  readonly setEditorWidth: (px: number) => void
  /** Record the rail's explicit open intent; a forced fullscreen close clears it. */
  readonly setOpen: (open: boolean) => void
  /** Record the compact presentation only; never persisted and never rewrites the desktop surface. */
  readonly setCompactOpen: (open: boolean) => void
  /**
   * Set the rightbar column width preference in the frame layout.
   *
   * The preview lifecycle does not call this: opening a document fits the
   * editor and tree inside the column the operator already chose.
   */
  readonly setRightbarWidth?: (px: number) => void
  /** Close through the resource owner's cleanup handler. */
  readonly closeTab: (tabId: TabId) => void
  readonly hooks: {
    readonly contextMenuTarget: HostObservable<ContextMenuTarget | null>
    readonly shortcuts: HostObservable<readonly ShortcutCatalogEntry[]>
    readonly tabTypes: HostObservable<readonly SidebarRightTabDefinition[]>
    /** One entry per page kind offering a guide box; what the rail draws. */
    readonly railItems: HostObservable<readonly SidebarRightRailItem[]>
    /** The global rail state: open intent, lit kind, and editor width. */
    readonly rail: HostObservable<SidebarRightRailState>
    /** Compact-only presentation: whether the operator explicitly opened a surface. */
    readonly compactOpen: HostObservable<boolean>
    /** This Session's latest request to make the pane holding a revealed tab glow. */
    readonly flash: HostObservable<SidebarRightFlash | undefined>
  }
  readonly keyedHooks: {
    readonly tabNavigation: (key: string) => HostObservable<SidebarRightTabNavigation>
  }
  /** Read a committed record's lifetime; never creates an occurrence. */
  readonly occurrence: (tab: Pick<TabRecord, 'id'>) => TabOccurrence
}

/** The column seat's props: session scope, so the session arrives as a standard prop. */
export type RightbarSeatProps =
  & PropsRuntime<'rightbar.session'>
  & Children
  & Store
  & PropsLocale<'sidebarRight'>
  & InjectFace<SidebarRightInjected>

/** Everything the panel needs, already bound to one session. */
interface PanelProps {
  readonly sessionId: SessionId
  readonly surface: SurfaceState
  readonly actions: Store['actions']
  readonly t: RightbarSeatProps['t']
  readonly renderSlot: Children['renderSlot']
  readonly openTab: SidebarRightInjected['openTab']
  readonly closeTab: SidebarRightInjected['closeTab']
  readonly getTabTriggerProps: NonNullable<DockSurfaceProps['getTabTriggerProps']>
  readonly tabMenuOpen: boolean
  readonly splitPane: SidebarRightInjected['splitPane']
  readonly toggleFullscreen: SidebarRightInjected['toggleFullscreen']
  readonly shortcuts: readonly ShortcutCatalogEntry[]
  readonly useTabTypes: RightbarSeatProps['useTabTypes']
  readonly useTabNavigation: RightbarSeatProps['useTabNavigation']
  readonly useStore: Store['useStore']
  readonly useFlash: RightbarSeatProps['useFlash']
  readonly occurrence: SidebarRightInjected['occurrence']
  readonly fullscreen: boolean
  /** This seat's view is the selected Conversation. */
  readonly active: boolean
  readonly retainTab: RightbarSeatProps['retainTab']
  /** Receives the kit's room-rule readings for the service's `split`. */
  readonly reportRoom: (fits: ReadonlyMap<PaneId, HalvesFit>) => void
}

/** The guide tab one pane holds, if any: a pane holds at most one. */
function guideIn(layout: LayoutState, paneId: PaneId): TabId | undefined {
  return findPaneContentTab(layout, paneId, pageAddress(GUIDE_KIND), GUIDE_KIND)
}

/**
 * Build the kit's intent face for one session out of the store's actions.
 * @param sessionId - the session the seat draws; every action is bound to it.
 * @param actions - the seat's bound store actions.
 * @param openTab - the navigation face's `openTab`, which the strip's add control asks for a guide through.
 * @returns the intents the kit reports gestures to.
 */
export function intentsFor(sessionId: SessionId, actions: Store['actions'], openTab: PanelProps['openTab'], closeTab?: PanelProps['closeTab'], splitPane?: PanelProps['splitPane']): DockIntents {
  return {
    focusTab: (tabId) => { actions.focusTab(sessionId, tabId) },
    focusPane: (paneId) => { actions.focusPane(sessionId, paneId) },
    splitPane: splitPane ?? ((paneId) => { actions.splitPane(sessionId, paneId) }),
    // The guide is unique per pane: the control is drawn only while its pane
    // holds none (`canAddTab` below) and asks for one there without regard to
    // guides in other panes; the store settles the open on a guide the pane
    // already holds, so the ask is idempotent all the same.
    addTab: (paneId) => { openTab(GUIDE_KIND, { paneId, revealIfOpened: false }) },
    closeTab: closeTab ?? ((tabId) => { actions.closeTab(sessionId, tabId) }),
    duplicateTab: (tabId) => { actions.duplicateTab(sessionId, tabId) },
    floatTab: (tabId, rect?: FloatRect) => { actions.floatTab(sessionId, tabId, rect) },
    unfloatPane: (paneId) => { actions.unfloatPane(sessionId, paneId) },
    placeTab: (tabId, toPaneId, index) => { actions.placeTab(sessionId, tabId, toPaneId, index) },
    dropTab: (tabId, paneId, zone) => { actions.dropTab(sessionId, tabId, paneId, zone) },
    moveFloat: (paneId, x, y) => { actions.moveFloat(sessionId, paneId, x, y) },
    resizeFloat: (paneId, rect) => { actions.resizeFloat(sessionId, paneId, rect) },
    resizeSplit: (splitId, sizes) => { actions.resizeSplit(sessionId, splitId, sizes) },
  }
}

function retainsBody(tab: TabRecord, definition: SidebarRightTabDefinition | undefined): boolean {
  return definition !== undefined && (definition.keepMounted === true || isContentTab(tab))
}

/** One tab's slot dispatch: which seat, and what to render when no type registered. */
interface TabSlotProps extends Pick<PanelProps, 'renderSlot' | 'occurrence' | 'useTabTypes' | 'useTabNavigation' | 'useStore' | 'fullscreen' | 'active' | 'retainTab' | 'shortcuts'> {
  readonly tab: TabRecord
  readonly seat: 'sidebar.right.pane.tab' | 'sidebar.right.pane.tab.title'
  readonly fallback: ReactNode
}

/**
 * Dispatch one tab's body or title with stable framework hooks and record lifetime.
 */
function TabSlot({
  renderSlot, occurrence, useTabTypes, useTabNavigation, useStore, fullscreen, shortcuts, active, retainTab, tab, seat, fallback,
}: TabSlotProps): ReactNode {
  const { id, signal, tabActions } = occurrence(tab)
  const definition = useTabTypes(types => types.find(definition => definition.kind === tab.kind))
  const retained = seat === 'sidebar.right.pane.tab' && retainsBody(tab, definition)
  useLayoutEffect(() => retained ? retainTab(tab.id, signal) : undefined, [retained, retainTab, tab.id, signal])
  const hookContext = useMemo((): TabHookContext => ({
    tabId: tab.id,
    shortcuts,
    title: seat === 'sidebar.right.pane.tab.title',
    fullscreen,
    active,
    signal,
    actions: tabActions,
    useStore,
    useTabNavigation,
  }), [tab.id, seat, fullscreen, active, signal, tabActions, useStore, useTabNavigation, shortcuts])
  const content = renderSlot(seat, {}, { entryKey: definition?.id ?? tab.kind, fallback, hookContext })
  return seat === 'sidebar.right.pane.tab.title'
    ? <span key={id} className={css.tabTitle} data-sidebar-right-tab={tab.id} data-sidebar-right-occurrence={id}>{content}</span>
    : (
      <div
        key={id}
        className={css.tabBody}
        data-sidebar-right-tab={tab.id}
        data-sidebar-right-occurrence={id}
        data-sidebar-right-kind={tab.kind}
      >{content}</div>
    )
}

/**
 * Dispatch a tab's body to its registered type.
 *
 * A kind with no registrant is a real state, not a defect: a session log can
 * carry a tab whose type shipped in a plugin that is no longer mounted. Saying so
 * is better than an empty pane.
 */
function bodiesFor(panel: PanelProps): TabRenderer {
  const { t, ...rest } = panel
  // Keyed by record: the kit draws one body per pane in one place, and the
  // keyed slot below keys on the type, so two tabs of one kind would otherwise
  // share a component instance and its local state (a scroll position, a ref).
  return tab => (
    <TabSlot
      key={tab.id}
      {...rest}
      tab={tab}
      seat="sidebar.right.pane.tab"
      fallback={<p className={css.unavailable} data-sidebar-right-unavailable>{t('tab.unavailable')}</p>}
    />
  )
}

/** Dispatch a tab's title to its registered type; without one the chip shows the title captured at open time. */
function titlesFor(panel: PanelProps): TabRenderer {
  return tab => <TabSlot key={tab.id} {...panel} tab={tab} seat="sidebar.right.pane.tab.title" fallback={tab.title} />
}

/** Expand-to-viewport glyph: four frame corners (figma extract). */
function FullscreenGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <g fill="currentColor" stroke="currentColor" strokeWidth="0.105646" strokeLinecap="square">
        <path d="M6.04798 2.13627V0.815964H5.99549L5.36158 0.817345V0.815964L3.39978 0.815274C3.01892 0.815274 2.67749 0.814821 2.39919 0.844967C2.10813 0.87655 1.80506 0.949512 1.52981 1.14949C1.3822 1.25681 1.25251 1.38652 1.14518 1.53412C0.945217 1.80935 0.872245 2.11246 0.840659 2.4035C0.810509 2.68178 0.810965 3.02324 0.810966 3.40409L0.811656 5.36589V5.9998L0.810966 6.05297L0.864137 6.05228H2.13196L2.18513 6.05297L2.18444 5.9998V5.36589L2.18513 3.40409C2.18513 2.99322 2.18631 2.73978 2.20653 2.55266C2.22499 2.38234 2.25273 2.34575 2.25556 2.34204C2.27837 2.31066 2.30635 2.28267 2.33774 2.25987C2.34207 2.25657 2.37978 2.22911 2.54835 2.21084C2.73548 2.19063 2.98893 2.18944 3.39978 2.18944L5.36158 2.18875L5.9948 2.18944H6.04867L6.04798 2.13627Z" />
        <path d="M9.94031 13.86L9.94031 15.1803L9.99279 15.1803L10.6267 15.179L10.6267 15.1803L12.5885 15.181C12.9694 15.181 13.3108 15.1815 13.5891 15.1513C13.8801 15.1198 14.1832 15.0468 14.4585 14.8468C14.6061 14.7395 14.7358 14.6098 14.8431 14.4622C15.0431 14.187 15.116 13.8838 15.1476 13.5928C15.1778 13.3145 15.1773 12.9731 15.1773 12.5922L15.1766 10.6304L15.1766 9.9965L15.1773 9.94333L15.1241 9.94402L13.8563 9.94402L13.8032 9.94333L13.8038 9.9965L13.8038 10.6304L13.8032 12.5922C13.8032 13.0031 13.802 13.2565 13.7817 13.4437C13.7633 13.614 13.7355 13.6506 13.7327 13.6543C13.7099 13.6856 13.6819 13.7136 13.6505 13.7364C13.6462 13.7397 13.6085 13.7672 13.4399 13.7855C13.2528 13.8057 12.9993 13.8069 12.5885 13.8069L10.6267 13.8076L9.99348 13.8069L9.93962 13.8069L9.94031 13.86Z" />
        <path d="M13.8568 6.05243H15.1771V5.99995L15.1757 5.36604H15.1771L15.1778 3.40423C15.1778 3.02337 15.1783 2.68194 15.1481 2.40365C15.1165 2.11259 15.0436 1.80952 14.8436 1.53427C14.7363 1.38666 14.6066 1.25697 14.459 1.14964C14.1837 0.949672 13.8806 0.8767 13.5896 0.845114C13.3113 0.814965 12.9698 0.815421 12.589 0.815421L10.6272 0.816112H9.99329L9.94011 0.815421L9.9408 0.868592V2.13641L9.94011 2.18958L9.99329 2.18889H10.6272L12.589 2.18958C12.9999 2.18958 13.2533 2.19077 13.4404 2.21099C13.6107 2.22944 13.6473 2.25719 13.651 2.26002C13.6824 2.28282 13.7104 2.31081 13.7332 2.34219C13.7365 2.34653 13.764 2.38424 13.7822 2.5528C13.8025 2.73993 13.8037 2.99339 13.8037 3.40423L13.8043 5.36604L13.8037 5.99926V6.05312L13.8568 6.05243Z" />
        <path d="M2.12951 9.94389L0.809205 9.94389L0.809205 9.99637L0.810586 10.6303L0.809205 10.6303L0.808514 12.5921C0.808514 12.9729 0.808061 13.3144 0.838207 13.5927C0.86979 13.8837 0.942753 14.1868 1.14273 14.4621C1.25005 14.6097 1.37976 14.7394 1.52736 14.8467C1.80259 15.0467 2.1057 15.1196 2.39674 15.1512C2.67502 15.1814 3.01648 15.1809 3.39733 15.1809L5.35913 15.1802L5.99304 15.1802L6.04621 15.1809L6.04552 15.1277L6.04552 13.8599L6.04621 13.8067L5.99304 13.8074L5.35913 13.8074L3.39733 13.8067C2.98646 13.8067 2.73302 13.8056 2.5459 13.7853C2.37559 13.7669 2.33899 13.7391 2.33528 13.7363C2.3039 13.7135 2.27591 13.6855 2.25311 13.6541C2.24981 13.6498 2.22235 13.6121 2.20408 13.4435C2.18387 13.2564 2.18268 13.0029 2.18268 12.5921L2.18199 10.6303L2.18268 9.99706L2.18268 9.9432L2.12951 9.94389Z" />
      </g>
    </svg>
  )
}

/** Restore-from-fullscreen glyph: two corners drawn inward (figma extract). */
function ExitFullscreenGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <g fill="currentColor" stroke="currentColor" strokeWidth="0.105646" strokeLinecap="square">
        <path d="M10.698 0.379607H9.43015L9.37698 0.378916L9.37767 0.432087V1.066L9.37698 4.0277C9.37698 4.40856 9.37653 4.74998 9.40667 5.02828C9.43826 5.31934 9.51053 5.62311 9.71051 5.89835C9.81779 6.04587 9.94762 6.1757 10.0951 6.28298C10.3704 6.48296 10.6741 6.55523 10.9652 6.58682C11.2435 6.61696 11.5849 6.61651 11.9658 6.61651L14.9275 6.61582H15.5614L15.6146 6.61651L15.6139 6.56334V5.29552L15.6146 5.24235L15.5614 5.24304H14.9275L11.9658 5.24235C11.5545 5.24235 11.3009 5.24191 11.1137 5.22163C10.9443 5.20329 10.9078 5.17501 10.9038 5.17191C10.8724 5.14911 10.8444 5.12112 10.8216 5.08974C10.8185 5.08566 10.7902 5.04908 10.7719 4.87982C10.7516 4.69263 10.7511 4.439 10.7511 4.0277L10.7505 1.066V0.432087L10.7511 0.378916L10.698 0.379607Z" />
        <path d="M5.29031 15.6167L6.55813 15.6167L6.6113 15.6174L6.61061 15.5642L6.61061 14.9303L6.6113 11.9686C6.6113 11.5878 6.61176 11.2463 6.58161 10.968C6.55003 10.677 6.47775 10.3732 6.27777 10.098C6.17049 9.95045 6.04067 9.82062 5.89315 9.71334C5.6179 9.51336 5.31413 9.44109 5.02307 9.40951C4.74478 9.37936 4.40335 9.37981 4.02249 9.37981L1.06079 9.3805L0.426879 9.3805L0.373708 9.37981L0.374398 9.43298L0.374398 10.7008L0.373708 10.754L0.426879 10.7533L1.06079 10.7533L4.02249 10.754C4.43379 10.754 4.68742 10.7544 4.87461 10.7747C5.04393 10.793 5.08047 10.8213 5.08453 10.8244C5.11591 10.8472 5.1439 10.8752 5.1667 10.9066C5.16982 10.9107 5.19808 10.9472 5.21642 11.1165C5.2367 11.3037 5.23714 11.5573 5.23714 11.9686L5.23783 14.9303L5.23783 15.5642L5.23714 15.6174L5.29031 15.6167Z" />
      </g>
    </svg>
  )
}

/** Neutral glyph for a rail item whose type contributed no guide icon. */
function RailNeutralGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/** Glyph for the bottom terminal panel toggle. */
function BottomTerminalGlyph(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.4" y="2.4" width="13.2" height="11.2" rx="1.8" stroke="currentColor" strokeWidth="1.2" />
      <path d="M1.4 9.6h13.2v2.2a1.8 1.8 0 0 1-1.8 1.8H3.2a1.8 1.8 0 0 1-1.8-1.8z" fill="currentColor" />
    </svg>
  )
}

/**
 * The panel's one control, placed by the rail: the presentation switch. The
 * rail's own lit icon is the way to collapse, so the chrome carries no
 * collapse control and the panel has no header of its own.
 */
function PanelChrome({
  fullscreen, autoFullscreen, actions, sessionId, onCloseForced, shortcuts, t,
}: {
  readonly fullscreen: boolean
  readonly autoFullscreen: boolean
  readonly actions: Store['actions']
  readonly sessionId: SessionId
  readonly onCloseForced: (() => void) | undefined
  readonly shortcuts: readonly ShortcutCatalogEntry[]
  readonly t: RightbarSeatProps['t']
}): ReactNode {
  const next: DockMode = fullscreen ? 'push' : 'fullscreen'
  const modeLabel = fullscreen ? t('chrome.exitFullscreen') : t('chrome.toFullscreen')
  const fullscreenShortcut = shortcuts.find(entry => entry.id === 'pane.fullscreen.toggle')
  return (
    <Tooltip label={modeLabel} shortcutKeys={fullscreenShortcut?.keys} side="bottom" delayMs={500}>
      <button
        type="button"
        className={css.iconButton}
        aria-label={modeLabel}
        aria-keyshortcuts={fullscreenShortcut?.aria}
        data-sidebar-right-mode={next}
        onClick={() => {
          if (fullscreen && autoFullscreen) {
            if (onCloseForced !== undefined) onCloseForced()
            else actions.setExpanded(sessionId, false)
          }
          actions.setMode(sessionId, next)
        }}
      >
        {fullscreen ? <ExitFullscreenGlyph /> : <FullscreenGlyph />}
      </button>
    </Tooltip>
  )
}

// enpoi: the always-visible icon rail (replaces the tab-strip presentation).
/**
 * The always-visible icon rail: one button per page kind in the live registry,
 * the surface-wide controls below them. Clicking an icon opens its page (and
 * focuses the panel on it); clicking the lit icon collapses the panel. The rail
 * never hides, with or without the panel.
 */
export function Rail({
  items, active, fullscreen, autoFullscreen, actions, sessionId, onSelect, onCloseForced, shortcuts = [], t,
}: {
  readonly items: readonly SidebarRightRailItem[]
  readonly active: string | undefined
  readonly fullscreen: boolean
  readonly autoFullscreen: boolean
  /** The mounted session's actions; absent while no session surface exists. */
  readonly actions?: Store['actions'] | undefined
  /** The mounted session; absent while no session surface exists. */
  readonly sessionId?: SessionId | undefined
  readonly onSelect: (kind: string) => void
  /** A forced fullscreen close clears the rail intent as well as collapsing. */
  readonly onCloseForced?: (() => void) | undefined
  readonly shortcuts?: readonly ShortcutCatalogEntry[]
  readonly t: RightbarSeatProps['t']
}): ReactNode {
  // enpoi: the rail's stylesheet reserves its 44px strip on the centre column
  // while the panel is collapsed; the marker lets that rule require a mounted
  // rail, so a host with no rail column keeps the full width.
  useEffect(() => {
    document.body.setAttribute(RAIL_MARKER, '')
    return () => { document.body.removeAttribute(RAIL_MARKER) }
  }, [])
  return (
    <nav className={css.rail} aria-label={t('rail.aria')} data-sidebar-right-rail data-dsh-tour="rightbar">
      <div className={css.railItems}>
        {items.map((item) => {
          const Icon = item.icon
          const label = item.title()
          const selected = active === item.kind
          return (
            <Tooltip key={item.kind} label={label} side="bottom" delayMs={400}>
              <button
                type="button"
                className={css.railButton}
                aria-label={label}
                aria-pressed={selected}
                data-sidebar-right-rail-item={item.kind}
                data-sidebar-right-rail-active={selected || undefined}
                data-dsh-tour={item.kind === CONTEXT_KIND ? 'context' : undefined}
                onClick={() => { onSelect(item.kind) }}
              >
                {Icon === undefined
                  ? <RailNeutralGlyph />
                  : <Icon size={18} />}
              </button>
            </Tooltip>
          )
        })}
      </div>
      <div className={css.railControls}>
        <Tooltip label={t('rail.bottomTerminal')} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t('rail.toggleBottomTerminal')}
            data-sidebar-right-bottom-toggle
            data-enpoi-terminal-bottom-toggle
            onClick={() => {
              window.dispatchEvent(new CustomEvent('enpoi-toggle-terminal-dock'))
            }}
          >
            <BottomTerminalGlyph />
          </button>
        </Tooltip>
        {actions !== undefined && sessionId !== undefined && (
          <PanelChrome
            fullscreen={fullscreen}
            autoFullscreen={autoFullscreen}
            actions={actions}
            sessionId={sessionId}
            onCloseForced={onCloseForced}
            shortcuts={shortcuts}
            t={t}
          />
        )}
      </div>
    </nav>
  )
}

/** The editor pane's split, as the seat resolved it for the panel box. */
interface EditorSplit {
  readonly tab: TabRecord | undefined
  /** The pane is mounted (the files page or an editor record wants it). */
  readonly mounted: boolean
  /** The pane is drawn open; stays open while the column is collapsed so the slide carries it. */
  readonly open: boolean
  /** The pane's divider is grabbable: open and on screen. */
  readonly live: boolean
  /** The preview owns the whole panel box; the dock waits behind the back control. */
  readonly single: boolean
  readonly width: number
  readonly onPreview: (width: number | undefined) => void
  readonly onCommit: (width: number) => void
}

/**
 * The panel box: the column's whole share, anchored beside the rail and slid
 * off the frame's right edge while collapsed. The editor pane and its divider
 * are children of this box, so one slide carries all three — the preview
 * cannot outrun or lag the panel, a frame drag resizes the one box whose flex
 * row splits, and a collapse leaves no gap behind. The docked surface fills
 * what the editor and its seam leave; the surface still owns the page's body,
 * the room rule, and the floating layer. A single-pane preview replaces the
 * split row with the file push; the dock stays mounted in the layout behind it.
 */
function SidebarPanel(panel: PanelProps & {
  readonly width: number
  readonly mobile: boolean
  readonly panelRef: RefObject<HTMLDivElement>
  readonly editor: EditorSplit
}): ReactNode {
  const { sessionId, surface, actions, t, openTab, width, mobile, reportRoom, fullscreen, panelRef, editor } = panel
  const { expanded } = surface.layout
  const types = panel.useTabTypes(value => value)
  const flash = panel.useFlash(value => value)
  // Each request plays at most once, and only on screen: the request current
  // when the panel mounts, or one arriving while its Session is hidden, is
  // already past. Hiding the Session ends a glow in progress.
  const played = useRef(flash?.serial)
  // The glow is DOM-only: the docking kit owns the pane elements it marks.
  useLayoutEffect(() => {
    if (flash === undefined || flash.serial === played.current) return undefined
    played.current = flash.serial
    return panel.active ? flashPane(panelRef.current, flash) : undefined
  }, [flash, panel.active, panelRef])
  // True from the render that opens the on-screen panel until a transition in
  // it ends, the panel closes, or it leaves the screen, which cancels the
  // slide; the stylesheet starts items mounted meanwhile at the closed position.
  const [opened, setOpened] = useState(expanded)
  const [opening, setOpening] = useState(false)
  if (opened !== expanded) {
    setOpened(expanded)
    setOpening(expanded && panel.active)
  } else if (opening && !panel.active) {
    setOpening(false)
  }
  const panelWidth = fullscreen ? (mobile ? '100%' : 'calc(100vw + 1px)') : `${Math.max(0, width - RAIL_WIDTH)}px`
  return (
    <div
      ref={panelRef}
      className={css.panel}
      style={{
        right: fullscreen ? 0 : RAIL_WIDTH,
        width: panelWidth,
        '--dsh-sidebar-right-panel-width': panelWidth,
      } as CSSProperties}
      data-sidebar-right-session={sessionId}
      data-sidebar-right-panel={fullscreen ? 'fullscreen' : 'push'}
      data-sidebar-right-open={expanded || undefined}
      data-sidebar-right-opening={opening || undefined}
      data-sidebar-right-single={editor.single || undefined}
      onTransitionEnd={opening ? () => { setOpening(false) } : undefined}
      // Dockkit hides individual docked hosts; floating descendants remain accessible.
      aria-hidden={(!expanded && surface.layout.floats.length === 0) || undefined}
    >
      {(editor.mounted || editor.single) && (
        <EditorPane
          panel={panel}
          tab={editor.tab}
          width={editor.single ? width : editor.width}
          open={editor.open}
          single={editor.single}
        />
      )}
      {editor.mounted && !editor.single && (
        <EditorDivider
          width={editor.width}
          open={editor.open}
          live={editor.live}
          onPreview={editor.onPreview}
          onCommit={editor.onCommit}
        />
      )}
      <div
        className={css.panelBody}
        data-sidebar-right-body
        data-sidebar-right-body-single={editor.single || undefined}
      >
        <DockLayout
          state={surface.layout}
          canSplit={canSplit(surface.layout) && dockPaneIds(surface.layout).length < 2}
          hideSplitWhenBlocked
          dropZones="horizontal"
          minPaneFraction={0.2}
          canAddTab={paneId => guideIn(surface.layout, paneId) === undefined}
          canCloseTab={tabId => canCloseTab(surface, tabId)}
          intents={intentsFor(sessionId, actions, openTab, panel.closeTab, panel.splitPane)}
          labels={dockLabels(t)}
          renderTab={bodiesFor(panel)}
          renderTabTitle={titlesFor(panel)}
          active={panel.active}
          keepMounted={tab => retainsBody(tab, types.find(type => type.kind === tab.kind))}
          getTabTriggerProps={panel.getTabTriggerProps}
          tabMenuOpen={panel.tabMenuOpen}
          onRoom={reportRoom}
        />
      </div>
    </div>
  )
}

// enpoi: the editor pane left of the file tree (old EditorHost split).
/**
 * The editor pane inside the panel box, left of the tree: the resource tab the
 * rail's file open landed. Its width is the split's free variable; the tree
 * takes the remainder and keeps its minimum while the box can supply it, so an
 * open fits the pane to the column the operator chose and the panel's own
 * slide carries the pane away.
 *
 * The pane stays mounted at width zero before its first record and after its
 * last, which gives both transitions a state to land on instead of a mount and
 * an unmount in one frame. In the single-preview presentation it fills the
 * panel, draws the back bar, and keeps the same body mounted across the
 * split/single resize.
 */
function EditorPane({ panel, tab, width, open, single }: {
  readonly panel: PanelProps
  readonly tab: TabRecord | undefined
  readonly width: number
  readonly open: boolean
  readonly single: boolean
}): ReactNode {
  return (
    <div
      className={css.editor}
      style={{ width: single ? '100%' : width }}
      data-sidebar-right-editor
      data-sidebar-right-editor-single={single || undefined}
      data-sidebar-right-file-push={single || undefined}
      data-sidebar-right-editor-open={open || undefined}
      aria-hidden={!open || undefined}
    >
      {single && open && tab !== undefined && (
        <div className={css.filePushBar} data-sidebar-right-file-bar>
          <button
            type="button"
            className={css.filePushBack}
            aria-label={panel.t('mobile.fileBack')}
            data-sidebar-right-file-back
            onClick={() => { panel.actions.clearEditor(panel.sessionId) }}
          >
            <IconChevronLeftOutlineRegular size={16} />
          </button>
          <span className={css.filePushTitle} data-sidebar-right-file-title>
            {titlesFor(panel)(tab)}
          </span>
        </div>
      )}
      {/* One body wrapper for both presentations: switching split/single only
          changes the pane's geometry, so the document component keeps its
          scroll position and caret instead of remounting. */}
      <div className={css.filePushBody} data-sidebar-right-file-body={single || undefined}>
        {open && tab !== undefined && bodiesFor(panel)(tab)}
      </div>
    </div>
  )
}

/**
 * The editor pane's drag divider: dragging it left widens the editor and
 * narrows the tree, because the two share the panel box.
 *
 * The handle stays mounted with its pane, riding the seam while the pane opens
 * and closes; `live` alone makes it interactive and visible on screen, so a
 * drag can never start on a moving or hidden edge.
 */
function EditorDivider({ width, open, live, onPreview, onCommit }: {
  /** The editor's current target width; a drag starts from it. */
  readonly width: number
  /** Whether the pane is drawn open enough for this handle to be the live one. */
  readonly open: boolean
  /** Whether the pane is open and on screen. */
  readonly live: boolean
  readonly onPreview: (width: number | undefined) => void
  readonly onCommit: (width: number) => void
}): ReactNode {
  const drag = useRef<{ pointerId: number; originX: number; startWidth: number; width: number } | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  // Easing a width while the pointer writes it would detach the pane edges
  // from the handle, so a gesture marks the body for the stylesheet and clears
  // the mark when it ends or this handle unmounts mid-gesture.
  useEffect(() => {
    if (!dragging) {
      document.body.removeAttribute(EDITOR_RESIZE_MARKER)
      return
    }
    document.body.setAttribute(EDITOR_RESIZE_MARKER, '')
    return () => { document.body.removeAttribute(EDITOR_RESIZE_MARKER) }
  }, [dragging])
  return (
    <div
      className={css.editorDivider}
      data-sidebar-right-editor-divider
      data-sidebar-right-editor-open={open || undefined}
      data-sidebar-right-editor-live={live || undefined}
      data-dragging={dragging || undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        // Set before the state commit so the first pointer move already runs
        // against paused transitions.
        document.body.setAttribute(EDITOR_RESIZE_MARKER, '')
        drag.current = { pointerId: event.pointerId, originX: event.clientX, startWidth: width, width }
        setDragging(true)
      }}
      onPointerMove={(event) => {
        const held = drag.current
        if (held === undefined || held.pointerId !== event.pointerId) return
        // Moving left (clientX < originX) shrinks the editor and grows the tree.
        // Moving right (clientX > originX) grows the editor and shrinks the tree.
        held.width = clampEditorWidth(held.startWidth + (event.clientX - held.originX))
        onPreview(held.width)
      }}
      onPointerUp={(event) => {
        const held = drag.current
        if (held === undefined || held.pointerId !== event.pointerId) return
        drag.current = undefined
        setDragging(false)
        onCommit(held.width)
      }}
      onPointerCancel={() => {
        drag.current = undefined
        setDragging(false)
        onPreview(undefined)
      }}
    />
  )
}

// enpoi: geometry of the rail and the editor pane beside the panel.
/** Width of the always-visible rail, in px; mirrors the stylesheet. */
const RAIL_WIDTH = 44
/** The Context page's kind; the tour spotlight targets its rail entry. */
const CONTEXT_KIND = 'dsh-context'
/** Body marker the rail sets while mounted; the stylesheet keys the collapsed strip reservation on it. */
const RAIL_MARKER = 'data-sidebar-right-rail-mounted'
/** Width of the editor pane's drag divider, in px; mirrors the stylesheet. */
const EDITOR_DIVIDER = 5
/** Narrowest tree/dock width the preview leaves in the panel box. */
const PANEL_MIN = 160
/**
 * Body marker the editor divider sets while it drags; the stylesheet pauses
 * the pane's eased widths on it so they stay 1:1 with the pointer.
 */
const EDITOR_RESIZE_MARKER = 'data-sidebar-right-editor-resizing'

/**
 * The right column's occupant: the rail (always), the panel it opens, the
 * editor pane beside the panel, and stable tab containers, docked or floating.
 * It is also where the frame learns the panel's presentation, because this is
 * the seat that knows it. `ctx.sidebarRight` names the on-screen Session
 * itself; this seat reports only what it renders with: the room its kit
 * measured and the automatic fullscreen rule of its frame width.
 */
export function RightbarSeat({
  sessionId, width, viewportWidth = 1440, canShow, mobile = false, useStore, actions, t, renderSlot,
  syncPresentation, measureRoom, reportAutoFullscreen, openTab, closeTab,
  useContextMenu, useContextMenuTarget, selectKind, setEditorWidth, setOpen, setCompactOpen,
  useTabTypes, useTabNavigation, useRail, useRailItems, useCompactOpen, useFlash,
  occurrence, retainTab, active, useShortcuts, splitPane, toggleFullscreen,
}: RightbarSeatProps): ReactNode {
  const { getTriggerProps } = useContextMenu()
  const getTabTriggerProps: PanelProps['getTabTriggerProps'] = (tab, paneId, handlers) =>
    getTriggerProps({ kind: 'tab', value: { sessionId, tab, paneId } }, handlers)
  // One store instance per session, so this map holds this session's surface.
  const tabMenuOpen = useContextMenuTarget(target => target?.kind === 'tab' && target.value.sessionId === sessionId)
  const shortcuts = useShortcuts(entries => entries)
  const surfaces = useStore(state => state.bySession)
  const surface = surfaces[sessionId]
  const railState = useRail(state => state)
  const railItems = useRailItems(items => items)
  const compactOpen = useCompactOpen(value => value)
  // Entering compact (or switching Session there) starts from the closed bar;
  // the stored surface's `expanded` remains the desktop preference. A layout
  // effect keeps a previous compact open from flashing a panel for one paint.
  useLayoutEffect(() => {
    if (mobile) setCompactOpen(false)
  }, [mobile, sessionId, setCompactOpen])
  const presentedSurface = surface !== undefined && mobile
    ? {
      ...surface,
      layout: {
        ...surface.layout,
        expanded: compactOpen,
        floats: compactOpen ? surface.layout.floats : [],
      },
    }
    : surface
  const expanded = presentedSurface !== undefined && presentedSurface.layout.expanded
  const shown = active && expanded
  // The compact shell owns the viewport and passes mobile:true; the desktop
  // frame keeps push until the saved mode or the room rule says otherwise.
  // A push that cannot claim its normal column falls back to the fullscreen
  // overlay instead of collapsing the panel or resetting the operator's mode.
  const overlayFallback = shown && !mobile && !canShow
  const autoFullscreen = mobile || viewportWidth < 768 || !canShow
  const fullscreen = autoFullscreen || presentedSurface?.layout.mode === 'fullscreen'
  const forcedFullscreen = mobile || overlayFallback || viewportWidth < 768
  const panelRef = useRef<HTMLDivElement | null>(null)
  // A reading never re-renders anything: the service applies it when it splits.
  const reportRoom = useCallback((fits: ReadonlyMap<PaneId, HalvesFit>): void => {
    measureRoom(paneId => fits.get(paneId)?.row !== false)
  }, [measureRoom])
  const track = shown && !mobile && !overlayFallback && !(viewportWidth < 768)
  const closeForced = useCallback(() => {
    if (mobile) {
      setCompactOpen(false)
      return
    }
    setOpen(false)
    actions.setExpanded(sessionId, false)
  }, [actions, mobile, sessionId, setCompactOpen, setOpen])

  // enpoi: the rail's lit kind is global: the operator's last choice, else the
  // first registered page. It stays lit whether or not the panel is drawn.
  const litKind = railState.kind ?? railItems[0]?.kind
  const litDefinition = useTabTypes(list => list.find(definition => definition.kind === litKind))
  // The rail's explicit intent is per origin; the surface it claims to describe
  // is host-mirrored. Without an intent, the surface the seat first saw answers
  // — the restored `expanded` value — so a fresh entry origin cannot close a
  // panel the host says was open. A surface that becomes expanded from outside
  // the rail (the host record arriving after the first paint) updates that
  // fallback; an internal collapse does not, so a closed last tab keeps the
  // rail's shipped open default.
  const restoredOpen = useRef<{ sessionId: SessionId; expanded: boolean } | undefined>(undefined)
  if (surface !== undefined) {
    const held = restoredOpen.current
    if (held?.sessionId !== sessionId || (surface.layout.expanded && !held.expanded)) {
      restoredOpen.current = { sessionId, expanded: surface.layout.expanded }
    }
  }
  const openIntent = mobile ? compactOpen : resolveRailOpen(railState.open, restoredOpen.current?.expanded)

  // enpoi: apply the intent to whichever session this seat now draws: a switch
  // from a session into a subagent session (and back) must not close the panel
  // or drop its page. A stored open intent opens even when the normal track
  // cannot fit: the presentation falls through to the fullscreen overlay rather
  // than staying closed or resetting the saved mode.
  //
  // A target with no surface yet (the first switch after a reload) is opened
  // here before paint, and `openContent` materializes as part of its plan: the
  // target's first painted frame already shows the panel expanded with its
  // page, so no open animation plays for what the operator never closed.
  useLayoutEffect(() => {
    // Compact boot and compact close are presentation events; they must not
    // adopt the host's desktop `expanded` or write it back.
    if (mobile) return
    // A retained background Session view must not open, close, or seed itself
    // while it is hidden: its surface is preserved for the switch back.
    if (!active) return
    if (surface === undefined) {
      if (openIntent && litKind !== undefined && litDefinition !== undefined) {
        const address = pageAddress(litKind)
        actions.openContent(sessionId, {
          kind: litKind, contentId: address, title: litDefinition.title(address),
        }, () => { /* the page open records no navigation parameters */ })
        return
      }
      actions.open(sessionId)
      return
    }
    if (openIntent) {
      if (litKind === undefined) return
      const address = pageAddress(litKind)
      // A kind that allows multiple pages stores each under its own address:
      // any tab of the kind already shows the lit page, so no second one opens.
      const litOpen = findContentTab(surface.layout, address, litKind) !== undefined
        || Object.values(surface.layout.tabs).some(tab => tab.kind === litKind)
      if (!surface.layout.expanded || !litOpen) {
        actions.openContent(sessionId, {
          kind: litKind, contentId: address, title: litDefinition?.title(address) ?? litKind,
        }, () => { /* the page open records no navigation parameters */ })
      }
    } else if (surface.layout.expanded) {
      actions.setExpanded(sessionId, false)
    }
  }, [actions, active, litDefinition, litKind, mobile, openIntent, sessionId, surface])

  // Touch devices: the back gesture leaves fullscreen before it touches
  // browser history. A viewport-derived, compact, or room-fallback fullscreen
  // collapses the panel; the wide-frame mode switch returns to push.
  useBackHandler('sidebar-right:fullscreen', () => {
    if (mobile || forcedFullscreen) closeForced()
    else actions.setMode(sessionId, 'push')
  }, shown && fullscreen)

  // Read only when the fullscreen command runs, after this commit has settled.
  useLayoutEffect(() => { reportAutoFullscreen(autoFullscreen) }, [reportAutoFullscreen, autoFullscreen])

  // The open/close slide needs no pulse of its own: the shell's window drag
  // watcher (ui-web) measures the marked rows every frame the surface moves and
  // sets the recall mark itself (electron#32341).

  // The seat's identity for the leave reports: one token per mounted seat.
  const seatToken = useMemo(() => Symbol('rightbar-seat'), [])
  // Fullscreen leaves the previous column report in force until its own slide
  // completes. Normal presentation and zero-duration transitions report before paint.
  useLayoutEffect(() => {
    // A global main panel (or a background Session view) hides this seat; the
    // frame already hid the column, and reporting the hidden state here would
    // collapse the retained track the returning panel must find unchanged.
    if (!active) return
    // A session the seat just switched to has no surface yet, and the layout
    // effect above opens it before paint; reporting the interim no-surface state
    // would hand the frame a collapse it would have to take back in the same
    // frame. The previous report stays in force for exactly that commit.
    if (surface === undefined && openIntent && canShow) return
    let disposed = false
    const reportWhenCovered = (): void => {
      if (disposed) return
      // A shown panel renders unconditionally and attaches its ref before this effect.
      const entering = shown && fullscreen
        ? (panelRef.current as HTMLDivElement).getAnimations().filter(animation =>
          'transitionProperty' in animation && animation.transitionProperty === 'transform'
          && animation.playState !== 'finished' && animation.playState !== 'idle')
        : []
      if (entering.length === 0) {
        syncPresentation({ shown, track, fullscreen })
        return
      }
      // Cancellation can replace the transition or remove it for reduced motion.
      void Promise.allSettled(entering.map(animation => animation.finished)).then(reportWhenCovered)
    }
    reportWhenCovered()
    return () => { disposed = true }
  }, [sessionId, shown, track, fullscreen, syncPresentation, surface, openIntent, canShow, active])
  // Leaving is part of that report: a seat that unmounts with its session must
  // hand the track back rather than leave one sized for a surface nobody draws.
  // The report is keyed by this seat and deferred a microtask, so a replacement
  // arriving in the same commit suppresses it while two true departures both run.
  useLayoutEffect(() => {
    seatLeaveReports.enter(seatToken)
    return () => {
      seatLeaveReports.leave(seatToken, () => {
        syncPresentation({ shown: false, track: false, fullscreen: false })
      })
    }
  }, [seatToken, syncPresentation])

  // The Tab domain is not synced here: the controller adopted this session's
  // store as the runtime minted it and reconciles on the store's own commits,
  // on screen or not.

  // enpoi: the editor pane's live width while its divider drags; the committed
  // value is the rail's persisted preference.
  const [previewWidth, setPreviewWidth] = useState<number | undefined>(undefined)
  // enpoi: the files page is the editor pane's anchor. A file resource open
  // lights `files` in the rail (service.ts), so the pane is visible exactly
  // while that anchor is in front: switching the rail away closes it, coming
  // back re-reveals the active record.
  const isFilesActive = litKind === 'files' || litKind === GUIDE_KIND
  const editorTab = surface?.editorTabId === undefined ? undefined : surface.layout.tabs[surface.editorTabId]
  // enpoi: the kit draws every pane's active tab: rendering the same record in
  // the editor would mount its body twice. A record dragged into a pane is
  // therefore left to the dock.
  const shownByDock = surface !== undefined && surface.editorTabId !== undefined
    && [...dockPaneIds(surface.layout), ...surface.layout.floats]
      .some(paneId => getPane(surface.layout, paneId).activeTabId === surface.editorTabId)
  // The pane is visible iff the column is expanded, the files page is the lit
  // rail tab, and a record is selected: the tree is always the visible anchor
  // beside it, and switching away collapses the pane in the same commit.
  const editorOpen = surface !== undefined
    && presentedSurface !== undefined
    && presentedSurface.layout.expanded
    && isFilesActive
    && editorTab !== undefined
    && !shownByDock
  const editorLive = editorOpen
  // The pane outlives its shown state by exactly the states that need a
  // zero-width end: the files page carries an empty pane so the first open has
  // something to grow from, and an editor tab keeps one so leaving the page or
  // closing the tab has something to shrink.
  const editorMounted = surface !== undefined && !mobile && (isFilesActive || editorTab !== undefined)

  // The preview and tree share the panel box the operator chose. The preview
  // yields first when the box cannot hold both: the tree keeps PANEL_MIN and
  // the preview takes the remainder. When even the preferred 200px preview
  // would not fit, or the panel is fullscreen, the preview owns the whole box
  // as a single pane and the dock waits behind the back control. The editor's
  // 200px drag minimum is a stored preference, never a visual floor.
  const available = Math.max(0, width - RAIL_WIDTH - (editorOpen ? EDITOR_DIVIDER : 0))
  const splitPreviewWidth = Math.max(0, available - PANEL_MIN)
  const singlePreview = editorOpen && (fullscreen || splitPreviewWidth < EDITOR_WIDTH_MIN)
  const filePush = shown && singlePreview
  useBackHandler('sidebar-right:file-push', () => { actions.clearEditor(sessionId) }, filePush)
  const editorWidth = editorOpen && !singlePreview
    ? Math.min(Math.max(0, previewWidth ?? railState.editorWidth), splitPreviewWidth)
    : 0
  const panel: PanelProps | undefined = presentedSurface === undefined ? undefined : {
    sessionId, actions, t, renderSlot, surface: presentedSurface, openTab, closeTab,
    getTabTriggerProps, tabMenuOpen, useTabTypes, useTabNavigation,
    useStore, useFlash, occurrence, fullscreen, reportRoom, active, retainTab, shortcuts, splitPane, toggleFullscreen,
  }
  return (
    <>
      {/* The mobile shell's bottom bar is the rail's equivalent; the 44px
          column never renders over a phone viewport. */}
      {!mobile && (
        <Rail
          items={railItems}
          active={shown ? litKind : undefined}
          fullscreen={fullscreen}
          autoFullscreen={forcedFullscreen}
          actions={actions}
          sessionId={sessionId}
          onSelect={selectKind}
          onCloseForced={closeForced}
          shortcuts={shortcuts}
          t={t}
        />
      )}
      {panel !== undefined && (
        <SidebarPanel
          {...panel}
          width={width}
          mobile={mobile}
          panelRef={panelRef}
          editor={{
            tab: editorTab, mounted: editorMounted, open: editorOpen, live: editorLive,
            single: singlePreview, width: editorWidth,
            onPreview: setPreviewWidth,
            onCommit: (px) => { setPreviewWidth(undefined); setEditorWidth(px) },
          }}
        />
      )}
    </>
  )
}
