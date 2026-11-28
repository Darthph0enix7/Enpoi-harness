/**
 * The store shell over the docking kit: one surface per session, held as plain
 * data so the kit's pure functions are the only thing that ever computes a
 * layout.
 *
 * Every action follows the same steps — mint the ids the intent needs, ask the
 * kit's planner what operations carry it out, let the settle planner keep every
 * pane populated, record it all as one history entry — and then assigns the
 * session's whole surface back in one go. Nothing here reaches into a draft to
 * edit a layout in place, which is what keeps the kit testable without a store
 * and keeps snapshot identity honest.
 *
 * The settle step is this product's rule, not the kit's: an intent never leaves
 * an expanded column with an empty pane — emptied side panes merge away, and an
 * empty root pane seeds the default page. A collapsed column may stand empty;
 * the seed waits for the expansion that would otherwise show nothing.
 *
 * A focus that changes nothing — a tab already active in its already-active
 * pane, a pane already active — plans nothing and records nothing, whoever
 * asks: the kit's chip click and `ctx.sidebarRight.focus` alike.
 *
 * So is page uniqueness: a pane holds at most one tab of each page kind (a tab
 * whose content is the kind's own page address — the guide, the explorer).
 * Opening a page into a pane that shows it focuses that tab, in that pane and
 * nowhere else, and a page dragged, dropped, or docked into such a pane merges
 * into the pane's own — the arriving tab closes and the pane's own is focused.
 * The kit plans none of this; it is decided here before its planners run.
 */
import { defineStore, type EngineStoreHandle, type EngineStoreInstance } from '@deepseek-ai/dsh-client-store'
import { clearSidebarLayout, readSidebarLayout, writeSidebarLayout } from './persistence.ts'
import type {
  DockMode, DockZone, FloatRect, History, LayoutOp, LayoutState, Mint, PaneId, PlannedTab, SplitId, TabId, TabRecord,
} from '@deepseek-ai/dsh-client-ui-dockkit'
import {
  activeDockPaneId, createInitialState, dockPaneIds, EMPTY_HISTORY, findContentTab, findPaneContentTab, findTabPane,
  getPane, planDropTab, planDuplicateTab, planFloatTab, planOpenContent, planPlaceTab, planResizeSplit, planSetExpanded,
  planSetMode, planSettle, planSplitPane, planUnfloatPane, record, replay, stepBack, stepForward,
} from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SidebarRightDestination, SidebarRightTabNavigation } from './contract/slots.ts'
import { GUIDE_KIND, pageAddress, type SidebarRightSeed } from './contract/seed.ts'
import type { SurfaceEnvelope, SurfacePersistence, StoredSurface } from './surface-storage.ts'

/** One session's docking surface: the layout, its sequence, and the id counter. */
export interface SurfaceState {
  readonly layout: LayoutState
  readonly history: History
  /** How many ids this surface has minted; carried so replay stays reproducible. */
  readonly minted: number
  // enpoi: the editor pane left of the sidebar draws this resource tab.
  /**
   * The resource tab the editor pane beside the panel shows, if any. Dropped
   * with the tab itself, so a record that left the layout can never be drawn.
   */
  readonly editorTabId: TabId | undefined
}

/**
 * Every session's surface, keyed by session id.
 *
 * Written mutable because an action receives this type as its draft; the
 * immutability that matters is behavioural — actions only ever assign a whole
 * new map, never reach into one.
 */
export interface SidebarRightState {
  bySession: Record<string, SurfaceState>
}

/** A planner call, as the store needs it: state and a mint in, operations out. */
type SurfacePlan = (state: LayoutState, mint: Mint, makeTab: (id: TabId) => TabRecord) => readonly LayoutOp[]

/**
 * Decide whether an explicit close may remove a tab.
 * @param surface - current surface.
 * @param tabId - tab requested for closing.
 * @returns false for a missing tab or the guide standing as the only docked tab.
 */
export function canCloseTab(surface: SurfaceState, tabId: TabId): boolean {
  const tab = surface.layout.tabs[tabId]
  return tab !== undefined && !(tab.kind === GUIDE_KIND && soleDockedTab(surface.layout, tabId))
}

/** Build the currently selected default tab. */
function seedRecord(id: TabId, seed: () => SidebarRightSeed): TabRecord {
  const initial = seed()
  return { id, kind: initial.kind, title: initial.title, contentId: pageAddress(initial.kind) }
}

/**
 * What the navigation controller asks the store to open, the address already
 * claimed. Placement is by `replaceTab` first, then `paneId`, then the active pane.
 */
export interface OpenContentIntent {
  readonly kind: string
  readonly contentId: string
  readonly title: string
  /** Land a new tab in this pane. */
  readonly paneId?: PaneId
  /** Split the target pane and put new content alone in the new pane. */
  readonly preferNewPane?: boolean
  /** Land new content in this tab's place and close it in the same entry; a reveal keeps it. See `SidebarRightPlacement.replaceTab`. */
  readonly replaceTab?: TabId
  /** Resource tabs reveal an existing identity by default; `false` permits duplicates. Pages always deduplicate within the target pane. */
  readonly revealIfOpened?: boolean
  // enpoi: resource opens land in the editor pane, not the panel's page.
  /**
   * Land the tab as the editor pane's tab instead of the panel's page: the
   * pane keeps its active page, and the settled tab is recorded as the editor's.
   * Resource opens beside the panel use this; page opens do not.
   */
  readonly editor?: boolean
  /** Settle in this host instead, ignoring every placement field above; see `SidebarRightOpenResourceOptions.destination`. */
  readonly destination?: SidebarRightDestination
}

/**
 * First tab showing (kind, contentId) in one host: docked panes in visual
 * order, or floating panels from the bottom of the stack.
 * @param state - current layout.
 * @param destination - the host searched.
 * @param contentId - the content identity.
 * @param kind - the claimed kind.
 * @returns the tab, or `undefined` when that host shows no such content.
 */
export function findHostContentTab(
  state: LayoutState, destination: SidebarRightDestination, contentId: string, kind: string,
): TabId | undefined {
  const panes = destination === 'sidebar' ? dockPaneIds(state) : state.floats
  for (const paneId of panes) {
    const found = findPaneContentTab(state, paneId, contentId, kind)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Plan an open into an explicit host: reveal the copy already there, else move
 * one copy from the other host, else open a new tab there. A move keeps the
 * tab record, so its occurrence survives the commit.
 * @param state - current layout.
 * @param mint - id source for a new tab or floating pane.
 * @param intent - the claimed content and its host.
 * @param destination - the host.
 * @returns the operations plus the tab they settle on.
 */
function planOpenIn(state: LayoutState, mint: Mint, intent: OpenContentIntent, destination: SidebarRightDestination): PlannedTab {
  const { kind, contentId, title } = intent
  const other = destination === 'sidebar' ? 'float' : 'sidebar'
  const here = findHostContentTab(state, destination, contentId, kind)
  const there = here === undefined ? findHostContentTab(state, other, contentId, kind) : undefined
  if (destination === 'sidebar') {
    const expand = planSetExpanded(state, true)
    if (here !== undefined) return { ops: [...expand, { type: 'focusTab', tabId: here }], tabId: here }
    const paneId = activeDockPaneId(state)
    if (there !== undefined) return { ops: [...expand, ...planUnfloatPane(state, findTabPane(state, there).id, paneId)], tabId: there }
    const opened = planOpenContent(state, mint, { kind, contentId, title, paneId, revealIfOpened: false })
    return { ops: [...expand, ...opened.ops], tabId: opened.tabId }
  }
  if (here !== undefined) return { ops: [{ type: 'focusTab', tabId: here }], tabId: here }
  if (there !== undefined) return { ops: planFloatTab(state, mint, there).ops, tabId: there }
  // A new floating tab passes through the default docked pane inside this one
  // entry, seated just after that pane's active tab so the pane's selection is
  // what it was once the tab leaves; no state between the two is ever committed.
  const paneId = activeDockPaneId(state)
  const pane = getPane(state, paneId)
  const index = pane.activeTabId === undefined ? 0 : pane.tabs.indexOf(pane.activeTabId) + 1
  const opened = planOpenContent(state, mint, { kind, contentId, title, paneId, index, revealIfOpened: false })
  return { ops: [...opened.ops, ...planFloatTab(state, mint, opened.tabId).ops], tabId: opened.tabId }
}

/** A mint that counts, so the surface can carry its position forward. */
function counting(from: number): { mint: Mint; used: () => number } {
  let counter = from
  // The mint is where a string becomes a branded id: the prefix names the kind,
  // the counter keeps every id of this surface unique.
  const mint = ((prefix: string): string => {
    counter += 1
    return `${prefix}${counter}`
  }) as Mint
  return { mint, used: () => counter }
}

/**
 * The surface a session starts with: collapsed, one pane, no tabs. The default
 * page is not seeded here — the settle rule seeds it when the column first
 * expands still empty, so a collapsed column never holds a page nobody asked
 * for, and an open into a fresh surface shows only what it opened.
 * @returns the initial surface.
 */
export function createSurface(): SurfaceState {
  const counter = counting(0)
  return {
    layout: createInitialState({ next: counter.mint }),
    history: EMPTY_HISTORY,
    minted: counter.used(),
    editorTabId: undefined,
  }
}

/** The tab showing `kind`'s page in a pane, if any. */
function panePage(state: LayoutState, paneId: PaneId, kind: string): TabId | undefined {
  return findPaneContentTab(state, paneId, pageAddress(kind), kind)
}

/**
 * The kind whose page a tab shows, or `undefined` for a resource tab. A pane
 * holds at most one page of each kind, so a page tab is never copied.
 */
function pageKind(state: LayoutState, tabId: TabId): string | undefined {
  const tab = state.tabs[tabId]
  return tab !== undefined && tab.contentId === pageAddress(tab.kind) ? tab.kind : undefined
}

/**
 * Whether a tab stands alone on the docked surface: its pane is the sole docked
 * pane and holds nothing else. Floating panels do not count — they render
 * whether or not the column is expanded.
 * @param state - current layout.
 * @param tabId - the tab asked about.
 * @returns `true` for the docked surface's only tab.
 */
export function soleDockedTab(state: LayoutState, tabId: TabId): boolean {
  const pane = findTabPane(state, tabId)
  return pane.host === 'dock' && pane.tabs.length === 1 && dockPaneIds(state).length === 1
}

/** Focus a tab: nothing to plan while it is its pane's active tab and its pane is the active one. */
function planFocusTab(state: LayoutState, tabId: TabId): readonly LayoutOp[] {
  const pane = findTabPane(state, tabId)
  return pane.activeTabId === tabId && state.activePaneId === pane.id ? [] : [{ type: 'focusTab', tabId }]
}

/** Focus a pane: nothing to plan while it is the active one. */
function planFocusPane(state: LayoutState, paneId: PaneId): readonly LayoutOp[] {
  return state.activePaneId === paneId ? [] : [{ type: 'focusPane', paneId }]
}

/**
 * Plan a tab's arrival in a docked pane: a page arriving where its kind's page
 * already shows merges into it, anything else plans as the kit does.
 * @param state - current layout.
 * @param tabId - the arriving tab.
 * @param toPaneId - the pane it arrives in.
 * @param otherwise - the kit's plan for the move.
 * @returns the operations.
 */
function arriving(state: LayoutState, tabId: TabId, toPaneId: PaneId, otherwise: () => readonly LayoutOp[]): readonly LayoutOp[] {
  const kind = pageKind(state, tabId)
  if (kind === undefined) return otherwise()
  const existing = panePage(state, toPaneId, kind)
  if (existing === undefined || existing === tabId) return otherwise()
  return [{ type: 'closeTab', tabId }, { type: 'focusTab', tabId: existing }]
}

/**
 * Run one planner against a surface, settle what it left behind, and record the
 * whole intent as one history entry.
 * @param surface - the session's current surface.
 * @param plan - the kit planner to consult.
 * @param seed - the registered default page for an empty docked pane.
 * @returns the next surface, or the same one when the intent changes nothing.
 */
function advance(surface: SurfaceState, plan: SurfacePlan, seed: () => SidebarRightSeed): SurfaceState {
  const counter = counting(surface.minted)
  const makeTab = (id: TabId): TabRecord => seedRecord(id, seed)
  const planned = plan(surface.layout, counter.mint, makeTab)
  if (planned.length === 0) return surface
  // The settle planner reads the state the intent produces, so it is applied
  // to a scratch copy first; the record then applies both parts once. The
  // seed factory is withheld while the intent leaves the column collapsed:
  // an empty collapsed column stays empty until the expansion that shows it.
  const after = replay(surface.layout, planned)
  const settled = planSettle(after, counter.mint, after.expanded ? makeTab : undefined)
  const stepped = record(surface.history, surface.layout, [...planned, ...settled])
  // enpoi: the editor record follows its tab: a commit that closed the editor
  // tab leaves no id behind for the pane to draw.
  const editorTabId = surface.editorTabId !== undefined && stepped.state.tabs[surface.editorTabId] !== undefined
    ? surface.editorTabId
    : undefined
  return { layout: stepped.state, history: stepped.history, minted: counter.used(), editorTabId }
}

/**
 * Replace one session's surface, leaving every other session by reference.
 *
 * A session with no surface yet gets its initial one even when the intent
 * changes nothing: materializing is itself the change.
 */
function seat(
  state: SidebarRightState,
  sessionId: string,
  next: (surface: SurfaceState) => SurfaceState,
): Record<string, SurfaceState> {
  const existing = state.bySession[sessionId]
  const updated = next(existing ?? createSurface())
  return updated === existing ? state.bySession : { ...state.bySession, [sessionId]: updated }
}

/** Declared write set; each entry is one settled intent. */
export type SidebarRightActions = {
  open: (draft: SidebarRightState, sessionId: string) => void
  setExpanded: (draft: SidebarRightState, sessionId: string, expanded: boolean) => void
  toggleExpanded: (draft: SidebarRightState, sessionId: string) => void
  setMode: (draft: SidebarRightState, sessionId: string, mode: DockMode) => void
  splitPane: (draft: SidebarRightState, sessionId: string, paneId?: PaneId, settled?: (paneId: PaneId) => void) => void
  openContent: (
    draft: SidebarRightState,
    sessionId: string,
    intent: OpenContentIntent,
    settled: (tabId: TabId) => void,
  ) => void
  duplicateTab: (draft: SidebarRightState, sessionId: string, tabId: TabId) => void
  closeTab: (draft: SidebarRightState, sessionId: string, tabId: TabId) => void
  /**
   * Drop the editor pane's record without closing its tab. The mobile file
   * push uses this as its back step: the document tab stays open (reopening
   * it from the tree reveals the same record), while the panel returns to the
   * page it was drawn beside.
   */
  clearEditor: (draft: SidebarRightState, sessionId: string) => void
  focusTab: (draft: SidebarRightState, sessionId: string, tabId: TabId) => void
  focusPane: (draft: SidebarRightState, sessionId: string, paneId: PaneId) => void
  placeTab: (draft: SidebarRightState, sessionId: string, tabId: TabId, toPaneId: PaneId, index: number) => void
  dropTab: (draft: SidebarRightState, sessionId: string, tabId: TabId, paneId: PaneId, zone: DockZone) => void
  floatTab: (draft: SidebarRightState, sessionId: string, tabId: TabId, rect?: FloatRect) => void
  unfloatPane: (draft: SidebarRightState, sessionId: string, paneId: PaneId) => void
  moveFloat: (draft: SidebarRightState, sessionId: string, paneId: PaneId, x: number, y: number) => void
  resizeFloat: (draft: SidebarRightState, sessionId: string, paneId: PaneId, rect: FloatRect) => void
  resizeSplit: (draft: SidebarRightState, sessionId: string, splitId: SplitId, sizes: readonly number[]) => void
  undo: (draft: SidebarRightState, sessionId: string) => void
  redo: (draft: SidebarRightState, sessionId: string) => void
}

/** One direction through the recorded sequence. */
type HistoryStepper =
  (history: History, state: LayoutState) => { history: History; state: LayoutState } | undefined

// enpoi: the editor record follows the history too.
/** Step a surface through the history in one direction. */
function stepped(surface: SurfaceState, step: HistoryStepper): SurfaceState {
  const moved = step(surface.history, surface.layout)
  if (moved === undefined) return surface
  const editorTabId = surface.editorTabId !== undefined && moved.state.tabs[surface.editorTabId] !== undefined
    ? surface.editorTabId
    : undefined
  return { ...surface, layout: moved.state, history: moved.history, editorTabId }
}

type SidebarRightStoreHandle = Omit<EngineStoreHandle<SidebarRightState, SidebarRightActions>, 'create'> & {
  create(scopeKey?: string): EngineStoreInstance<SidebarRightState, SidebarRightActions> & {
    /** Detach the layout mirror without deleting the saved layout. */
    stopLayoutPersistence(): void
  }
}

/**
 * Create the Sidebar store handle with per-Session JSON persistence in localStorage.
 *
 * The default page arrives as a thunk: a pane is seeded when a split or an
 * expansion of an empty column needs one, which can be long after the store was
 * built and in a language the user has since changed to.
 * @param seed - the registered default page, read at each mint.
 * @returns the handle; its instances can stop mirroring layouts without clearing storage.
 */
export function createSidebarRightStore(
  seed: () => SidebarRightSeed,
): SidebarRightStoreHandle {
  const handle = defineStore<SidebarRightState, SidebarRightActions>({
    init: (): SidebarRightState => ({ bySession: {} }),
    actions: {
      // Materialize a session's surface without changing it, so the first read
      // after a session switch sees the collapsed empty column rather than nothing.
      open: (d, sessionId: string) => { d.bySession = seat(d, sessionId, surface => surface) },
      setExpanded: (d, sessionId: string, expanded: boolean) => {
        d.bySession = seat(d, sessionId, s => advance(s, state => planSetExpanded(state, expanded), seed))
      },
      toggleExpanded: (d, sessionId: string) => {
        d.bySession = seat(d, sessionId, s => advance(s, state => planSetExpanded(state, !state.expanded), seed))
      },
      // Switching presentation is recorded like any other change, so stepping
      // back through the sequence puts the surface back the way it was drawn.
      setMode: (d, sessionId: string, mode: DockMode) => {
        d.bySession = seat(d, sessionId, s => advance(s, state => planSetMode(state, mode), seed))
      },
      // `settled` reports the pane the split created, synchronously, because
      // actions return nothing; it is not called when nothing was split.
      splitPane: (d, sessionId: string, paneId?: PaneId, settled?: (paneId: PaneId) => void) => {
        d.bySession = seat(d, sessionId, (s) => {
          const next = advance(s, (state, mint, makeTab) => dockPaneIds(state).length >= 2
            || getPane(state, paneId ?? activeDockPaneId(state)).tabs.length === 0
            ? []
            : planSplitPane(state, mint, paneId, makeTab), seed)
          if (settled !== undefined && next !== s) {
            const before = new Set(dockPaneIds(s.layout))
            for (const id of dockPaneIds(next.layout)) {
              if (!before.has(id)) settled(id)
            }
          }
          return next
        })
      },
      // One entry carries the whole open: revealing the column (an open behind
      // a collapsed panel is not an open) unless it reveals or replaces a
      // floating tab, focusing or seating the tab, and closing the tab new
      // content replaces. `settled` reports the tab the planner landed on,
      // synchronously, because actions return nothing.
      openContent: (d, sessionId: string, intent, settled) => {
        let editorTabId: TabId | undefined
        d.bySession = seat(d, sessionId, (s) => {
          const next = advance(s, (state, mint) => {
            if (intent.destination !== undefined) {
              const planned = planOpenIn(state, mint, intent, intent.destination)
              settled(planned.tabId)
              return planned.ops
            }
            const { kind, contentId, title } = intent
            // A `replaceTab` tab that has closed since names no place, as the controller reads it.
            const replace = intent.replaceTab !== undefined && state.tabs[intent.replaceTab] !== undefined ? intent.replaceTab : undefined
            // A docked replaced tab lends its pane and slot; a floating one is
            // replaced in its panel below, because a floating pane holds one tab.
            const replaced = replace === undefined ? undefined : findTabPane(state, replace)
            const lent = replaced?.host === 'dock' ? replaced : undefined
            const paneId = lent?.id ?? intent.paneId
            const index = lent === undefined || replace === undefined ? undefined : lent.tabs.indexOf(replace)
            // A page is unique per pane, not per surface: the replaced tab's pane,
            // docked or floating, or the pane it would land in may already show
            // it, which is then the tab this open settles on. The same page in
            // another pane never draws the open away — the kit's cross-pane
            // reveal is for resources only.
            const page = contentId === pageAddress(kind)
            // enpoi: the editor pane's open reveals the same record wherever it sits —
            // it draws a resource tab, not a pane — and never focuses it, so the
            // panel keeps showing its page beside the editor. An explicit
            // `revealIfOpened: false` still permits a second copy.
            const editor = intent.editor === true && !page
            const activeBefore = editor ? getPane(state, paneId ?? activeDockPaneId(state)).activeTabId : undefined
            const held = page ? panePage(state, replaced?.id ?? paneId ?? activeDockPaneId(state), kind) : undefined
            const revealed = page
              ? held
              : intent.revealIfOpened === false ? undefined : findContentTab(state, contentId, kind)
            // New content replacing a floating tab takes its place in the same
            // pane, at its rectangle and stacking index, without expanding the column.
            if (!editor && replace !== undefined && revealed === undefined && replaced?.host === 'float') {
              const tab = { id: mint('tab'), kind, contentId, title }
              settled(tab.id)
              return [
                { type: 'closeTab', tabId: replace },
                { type: 'insertPane', pane: { ...replaced, tabs: [tab.id], activeTabId: tab.id }, tabs: [tab],
                  attach: { mode: 'float', index: state.floats.indexOf(replaced.id) } },
                { type: 'focusTab', tabId: tab.id },
              ]
            }
            // A reveal of a floating tab raises its panel and leaves the column as it is.
            const ops: LayoutOp[] = !editor && revealed !== undefined && findTabPane(state, revealed).host === 'float'
              ? []
              : [...planSetExpanded(state, true)]
            // enpoi: neither an editor open nor a page open splits — the editor pane
            // owns the record, and a page is unique per pane already. A plain
            // resource open may prefer a pane of its own.
            let openedInNewPane: TabId | undefined
            const split = intent.preferNewPane === true && !editor && replace === undefined && revealed === undefined
              ? planSplitPane(state, mint, paneId, (id) => {
                openedInNewPane = id
                return { id, kind, contentId, title }
              })
              : []
            const planned = revealed !== undefined
              ? {
                ops: editor ? [] : [{ type: 'focusTab' as const, tabId: revealed }],
                tabId: revealed,
              }
              : openedInNewPane !== undefined
                ? { ops: split, tabId: openedInNewPane }
                : planOpenContent(state, mint, {
                  kind,
                  contentId,
                  title,
                  ...paneId === undefined ? {} : { paneId },
                  ...index === undefined ? {} : { index },
                  ...page || editor
                    ? { revealIfOpened: false }
                    : intent.revealIfOpened === undefined ? {} : { revealIfOpened: intent.revealIfOpened },
                })
            ops.push(...planned.ops)
            // enpoi: opening seats the new tab active; the editor puts the page back.
            if (editor && revealed === undefined && activeBefore !== undefined && activeBefore !== planned.tabId) {
              ops.push({ type: 'focusTab', tabId: activeBefore })
            }
            // A reveal keeps the replaced tab; only new content takes its place.
            if (replace !== undefined && revealed === undefined) ops.push({ type: 'closeTab', tabId: replace })
            if (editor) editorTabId = planned.tabId
            settled(planned.tabId)
            return ops
          }, seed)
          // enpoi: record the editor's tab in the same commit as its open.
          return editorTabId === undefined ? next : { ...next, editorTabId }
        })
      },
      // A page is never copied: the copy would sit beside it in the same pane.
      duplicateTab: (d, sessionId: string, tabId: TabId) => {
        d.bySession = seat(d, sessionId, s =>
          advance(s, (state, mint) => pageKind(state, tabId) !== undefined ? [] : planDuplicateTab(state, mint, tabId).ops, seed))
      },
      // A tab already gone — closed twice by a racing callback and the user — is
      // left alone rather than handed to the kit, which refuses an unknown tab.
      // The docked surface's last tab follows the close rule, whoever asks: the
      // guide stays (the kit hides its close routes through `canCloseTab`, and
      // this plan refuses the programmatic path), and anything else closes
      // together with the column, which stays empty until an expansion seeds
      // the then-current default page.
      closeTab: (d, sessionId: string, tabId: TabId) => {
        d.bySession = seat(d, sessionId, s => advance(s, (state) => {
          if (!canCloseTab(s, tabId)) return []
          if (!soleDockedTab(state, tabId)) return [{ type: 'closeTab', tabId }]
          // The collapse also leaves fullscreen: the reopened column shows only
          // the reseeded default page, which never earns the whole window.
          return [{ type: 'closeTab', tabId }, ...planSetMode(state, 'push'), ...planSetExpanded(state, false)]
        }, seed))
      },
      focusTab: (d, sessionId: string, tabId: TabId) => {
        d.bySession = seat(d, sessionId, s => advance(s, state => planFocusTab(state, tabId), seed))
      },
      // The editor record is viewing state beside the layout, not part of it:
      // clearing it records no plan and leaves the document tab itself open.
      clearEditor: (d, sessionId: string) => {
        d.bySession = seat(d, sessionId, surface =>
          surface.editorTabId === undefined ? surface : { ...surface, editorTabId: undefined })
      },
      focusPane: (d, sessionId: string, paneId: PaneId) => {
        d.bySession = seat(d, sessionId, s => advance(s, state => planFocusPane(state, paneId), seed))
      },
      placeTab: (d, sessionId: string, tabId: TabId, toPaneId: PaneId, index: number) => {
        d.bySession = seat(d, sessionId, s =>
          advance(s, state => arriving(state, tabId, toPaneId, () => planPlaceTab(state, tabId, toPaneId, index)), seed))
      },
      // Only a centre release lands in the target pane; an edge release makes a
      // new pane, where nothing can already be — and when the release drags a
      // pane's only tab to that pane's own edge, the default page backfills it.
      dropTab: (d, sessionId: string, tabId: TabId, paneId: PaneId, zone: DockZone) => {
        d.bySession = seat(d, sessionId, s => advance(s, (state, mint, makeTab) => {
          if (zone === 'top' || zone === 'bottom') return []
          if (zone !== 'center' && dockPaneIds(state).length >= 2) return []
          const plan = (): readonly LayoutOp[] => planDropTab(state, mint, tabId, paneId, zone, makeTab)
          return zone === 'center' ? arriving(state, tabId, paneId, plan) : plan()
        }, seed))
      },
      floatTab: (d, sessionId: string, tabId: TabId, rect?: FloatRect) => {
        d.bySession = seat(d, sessionId, s =>
          advance(s, (state, mint) => planFloatTab(state, mint, tabId, rect).ops, seed))
      },
      // A floating pane holds one tab; docking it back expands the column and
      // lands in the active docked pane, and only a page is subject to the
      // merge rule there.
      unfloatPane: (d, sessionId: string, paneId: PaneId) => {
        d.bySession = seat(d, sessionId, s => advance(s, (state) => {
          const floated = getPane(state, paneId).tabs[0]
          const plan = (): readonly LayoutOp[] => planUnfloatPane(state, paneId)
          /* v8 ignore next -- a floating pane holds exactly one tab. */
          const ops = floated === undefined ? plan() : arriving(state, floated, activeDockPaneId(state), plan)
          return [...planSetExpanded(state, true), ...ops]
        }, seed))
      },
      moveFloat: (d, sessionId: string, paneId: PaneId, x: number, y: number) => {
        d.bySession = seat(d, sessionId, s => advance(s, () => [{ type: 'moveFloat', paneId, x, y }], seed))
      },
      resizeFloat: (d, sessionId: string, paneId: PaneId, rect: FloatRect) => {
        d.bySession = seat(d, sessionId, s => advance(s, () => [{ type: 'resizeFloat', paneId, rect }], seed))
      },
      resizeSplit: (d, sessionId: string, splitId: SplitId, sizes: readonly number[]) => {
        d.bySession = seat(d, sessionId, s => advance(s, () => planResizeSplit(splitId, sizes, 0.2), seed))
      },
      undo: (d, sessionId: string) => {
        d.bySession = seat(d, sessionId, s => stepped(s, stepBack))
      },
      redo: (d, sessionId: string) => {
        d.bySession = seat(d, sessionId, s => stepped(s, stepForward))
      },
    },
  })
  // enpoi: upstream's per-session layout mirror rides along with the fork's
  // surface storage. It keeps every commit's layout under the key the tab
  // inventory's startup discovery reads, so dormant sessions publish their open
  // tabs without a seat; the fork's binding (below) restores the richer record
  // — editor pane and navigation included — and takes precedence over it.
  return { ...handle, create(scopeKey?: string) {
    const instance = handle.create(scopeKey)
    if (scopeKey === undefined) return { ...instance, stopLayoutPersistence: () => {} }
    const saved = readSidebarLayout(scopeKey)
    if (saved !== undefined) instance.store.set({ bySession: { [scopeKey]: saved } })
    const stopLayoutPersistence = instance.subscribe(() => {
      const surface = instance.getSnapshot().bySession[scopeKey]
      if (surface !== undefined) writeSidebarLayout(scopeKey, surface)
    })
    return { ...instance, stopLayoutPersistence, clearPersisted: () => {
      stopLayoutPersistence()
      clearSidebarLayout(scopeKey)
    } }
  } }
}

// enpoi: the fork persists each session's surface — layout, editor record, and
// navigation; upstream's layout mirror above is the tab inventory's discovery
// source, and this binding is the authority wherever both hold the session.
/** How long a commit waits before its surface is stored; a drag or tab churn collapses into one write. */
const PERSIST_DELAY_MS = 400

/** How long a written record waits before it reaches the server; a burst of commits collapses into one push. */
const SURFACE_PUSH_DELAY_MS = 1000

/** One `enpoiUiState.*` call's outcome. */
type UiStateResult<T> = { ok: true; value: T } | { ok: false; message: string }

/** Whether a wire value is a JSON object rather than an array or a primitive. */
function isWireRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Non-negative integer revision from a server record or response, when present. */
function readRevision(value: unknown): number | undefined {
  if (!isWireRecord(value)) return undefined
  const rev = value.revision
  return typeof rev === 'number' && Number.isInteger(rev) && rev >= 0 ? rev : undefined
}

/** Conflict fields returned by `enpoiUiState.put` when a conditional write lost a revision race. */
function parsePutConflict(value: unknown): {
  readonly revision: number | undefined
  readonly record: Record<string, unknown> | undefined
} | undefined {
  if (!isWireRecord(value) || value.ok !== false || value.conflict !== true) return undefined
  return {
    revision: readRevision(value),
    record: isWireRecord(value.record) ? value.record : undefined,
  }
}

/** The `enpoiUiState.get` or winning conflict surface, or `undefined` when the record holds none. */
function remoteSurface(value: unknown, persistence: SurfacePersistence): StoredSurface | undefined {
  if (!isWireRecord(value)) return undefined
  const fallback = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
    ? Math.max(0, Math.floor(value.updatedAt))
    : 0
  return persistence.readRemote(value.surface, fallback)
}

/** Canonical JSON of a surface and its navigation (matching `SurfaceEnvelope.value`). */
function surfaceContentJson(
  surface: SurfaceState,
  navigation: Readonly<Record<string, SidebarRightTabNavigation>>,
): string {
  return JSON.stringify({
    layout: surface.layout,
    minted: surface.minted,
    ...surface.editorTabId === undefined ? {} : { editorTabId: surface.editorTabId },
    navigation,
  })
}

let uiStateSeq = 0

/**
 * One `enpoiUiState.*` call over the shared client-request envelope, the same
 * POST-per-method pattern `/api/enpoiGit.*` uses.
 * @param method - remote endpoint (`enpoiUiState.get`, `enpoiUiState.put`).
 * @param args - exact named wire arguments.
 * @returns the business value or a displayable failure message.
 */
async function uiStateRpc<T>(method: string, args: Record<string, unknown>): Promise<UiStateResult<T>> {
  try {
    const response = await fetch(`/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        method,
        rpcId: `${method}-${uiStateSeq += 1}`,
        payload: { args },
      }),
    })
    if (!response.ok) return { ok: false, message: `gateway responded ${response.status}` }
    const json = await response.json() as {
      result?: { ok?: boolean; value?: unknown; error?: { message?: unknown } }
    }
    const result = json.result
    if (result?.ok !== true) {
      const message = result?.error?.message
      return { ok: false, message: typeof message === 'string' && message !== '' ? message : 'ui state request was rejected' }
    }
    return { ok: true, value: result.value as T }
  } catch (error: unknown) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** The half of a session's server sync the persistence binding drives. */
interface SurfaceSync {
  /** Mirror one freshly written record after the quiet window; bursts coalesce. */
  mirror: (envelope: SurfaceEnvelope) => void
  /** Cancel pending work; the session's teardown calls this. */
  stop: () => void
}

/**
 * Keep one session's column on the server: fetch the server's record once at
 * attach and adopt it when it is newer, then mirror every local write.
 *
 * Pushes serialize per binding (at most one `enpoiUiState.put` in flight) and
 * send `expectedRevision` when the server carries revisions. On conflict, the
 * binding adopts a newer remote winner only when local state has no unsaved
 * edit in flight; otherwise it rebases onto the winner's revision and retries
 * once without dropping local changes. Older servers without `revision` keep
 * timestamp-ordered behavior.
 *
 * A failed read leaves the session local-only, silently: without the server's
 * record there is no honest ordering, so a blind push could overwrite a newer
 * remote column. A failed write only skips that attempt — the local store is
 * never touched, one log line marks the first failure, and the next change
 * retries.
 *
 * @param instance - the session's store instance.
 * @param sessionId - the session whose surface this instance holds.
 * @param persistence - the versioned storage that owns the record.
 * @returns the mirror sink and stop for the persistence binding.
 */
function bindSurfaceSync(
  instance: EngineStoreInstance<SidebarRightState, SidebarRightActions>,
  sessionId: string,
  persistence: SurfacePersistence,
): SurfaceSync {
  const noop: SurfaceSync = { mirror: () => {}, stop: () => {} }
  if (typeof localStorage === 'undefined' || typeof fetch !== 'function') return noop
  const localAt = persistence.read(sessionId)?.updatedAt ?? 0
  let stopped = false
  let adopting = false
  let readFailed = false
  let readComplete = false
  let failureLogged = false
  let inFlight = false
  let knownRevision: number | undefined
  let syncedSurfaceJson: string | undefined
  let localSeq = 0
  let rebaseRetrySeq: number | undefined
  /** Serialized surface value of the last successful push; identical content never rewrites on the server. */
  let lastPushedJson = ''
  let pushTimer: ReturnType<typeof setTimeout> | undefined
  let pending: SurfaceEnvelope | undefined
  let lastSeenSurface = instance.getSnapshot().bySession[sessionId]

  const unsubscribeStore = instance.store.subscribe(() => {
    if (stopped || adopting) return
    const current = instance.getSnapshot().bySession[sessionId]
    if (current === lastSeenSurface) return
    lastSeenSurface = current
    if (readComplete) localSeq += 1
  })

  const adopt = (remote: StoredSurface, rev: number | undefined): void => {
    adopting = true
    pending = undefined
    if (pushTimer !== undefined) clearTimeout(pushTimer)
    pushTimer = undefined
    if (rev !== undefined) knownRevision = rev
    const json = surfaceContentJson(remote.surface, remote.navigation)
    syncedSurfaceJson = json
    lastPushedJson = json
    persistence.cache(sessionId, remote)
    instance.store.update((draft) => { draft.bySession[sessionId] = remote.surface })
    lastSeenSurface = instance.getSnapshot().bySession[sessionId]
    adopting = false
  }

  const push = (): void => {
    if (stopped || readFailed || !readComplete || inFlight) return
    const next = pending
    if (next === undefined) return
    const targetSeq = localSeq
    const json = JSON.stringify(next.value)
    pending = undefined
    if (json === lastPushedJson) return
    const expectedRevision = knownRevision
    const baseJson = syncedSurfaceJson
    inFlight = true
    const patch: Record<string, unknown> = { surface: next }
    if (expectedRevision !== undefined) patch.expectedRevision = expectedRevision

    void uiStateRpc<unknown>('enpoiUiState.put', { sessionId, patch })
      .then((result) => {
        inFlight = false
        if (stopped) return
        if (!result.ok) {
          if (!failureLogged) {
            failureLogged = true
            console.error(`enpoiUiState.put (surface) failed for session "${sessionId}": ${result.message}`)
          }
          return
        }
        failureLogged = false

        const conflict = parsePutConflict(result.value)
        if (conflict !== undefined) {
          const winnerRev = conflict.revision
          const winner = conflict.record === undefined ? undefined : remoteSurface(conflict.record, persistence)
          const winnerJson = winner === undefined ? undefined : surfaceContentJson(winner.surface, winner.navigation)
          const serverRevNewer = winnerRev !== undefined && winnerRev > (expectedRevision ?? -1)
          const unchangedRemoteSurface = winnerJson === undefined || (baseJson !== undefined && winnerJson === baseJson)
          if (serverRevNewer) {
            knownRevision = winnerRev
            if (winnerJson !== undefined) syncedSurfaceJson = winnerJson
          }

          // Never drop a newer local edit made while this push was in flight.
          if (localSeq > targetSeq || pending !== undefined || pushTimer !== undefined) {
            if (pending !== undefined && pushTimer === undefined) push()
            return
          }

          if (winnerJson !== undefined && winnerJson === json) {
            lastPushedJson = json
            return
          }

          if (serverRevNewer && unchangedRemoteSurface) {
            if (rebaseRetrySeq !== targetSeq) {
              rebaseRetrySeq = targetSeq
              pending = next
              push()
            }
            return
          }

          if (winner !== undefined && serverRevNewer) {
            adopt(winner, winnerRev)
          }
          return
        }

        const newRev = readRevision(result.value)
        if (newRev !== undefined) knownRevision = newRev
        syncedSurfaceJson = json
        lastPushedJson = json
        if (pending !== undefined && pushTimer === undefined) push()
      })
  }

  const mirror = (envelope: SurfaceEnvelope): void => {
    if (readFailed) return
    localSeq += 1
    pending = envelope
    if (pushTimer !== undefined) clearTimeout(pushTimer)
    pushTimer = setTimeout(() => {
      pushTimer = undefined
      // The read is still in flight; its handler decides what supersedes what.
      if (readComplete) push()
    }, SURFACE_PUSH_DELAY_MS)
  }

  void uiStateRpc<unknown>('enpoiUiState.get', { sessionId }).then((result) => {
    if (stopped) return
    if (!result.ok) {
      readFailed = true
      pending = undefined
      return
    }
    readComplete = true
    const remoteRev = readRevision(result.value)
    if (remoteRev !== undefined) knownRevision = remoteRev
    const remote = remoteSurface(result.value, persistence)
    if (remote !== undefined) syncedSurfaceJson = surfaceContentJson(remote.surface, remote.navigation)
    const stored = persistence.read(sessionId)
    let localNow = Math.max(localAt, stored?.updatedAt ?? 0)
    if (remote === undefined && stored !== undefined && localNow === 0) {
      // A record stored before the mirror existed carries no revision time;
      // give it one so it can seed the server and order future merges.
      const minted = { ...stored, updatedAt: Date.now() }
      persistence.cache(sessionId, minted)
      localNow = minted.updatedAt
    }
    if (remote !== undefined && (localAt === 0 || remote.updatedAt > localNow)) {
      // The server's record supersedes everything local; a column the seat
      // materialized for the first paint is not the operator's work.
      adopt(remote, remoteRev)
      return
    }
    // Local is newer (or the server has nothing): seed the server from here.
    if (pending === undefined && localNow > (remote?.updatedAt ?? 0)) {
      pending = persistence.payload(sessionId)
    }
    push()
  })

  return {
    mirror,
    stop: () => {
      stopped = true
      unsubscribeStore()
      if (pushTimer !== undefined) clearTimeout(pushTimer)
      pushTimer = undefined
      pending = undefined
    },
  }
}

/**
 * Restore one session's surface and keep it stored.
 *
 * The restore fills a session the store has no state for, so a fresh page load
 * seeds the column and a live in-memory surface is never overwritten; with
 * `takePrecedence` it also replaces a surface the layout mirror already put
 * there, because the fork's stored record is the richer one. The restore runs
 * before the subscription, so reading a stored surface never echoes it straight
 * back to storage.
 *
 * enpoi: the server mirror rides this binding. The stored record is written
 * first (0ms cache semantics unchanged), then mirrored after the quiet window.
 *
 * @param instance - the session's store instance, fresh from the engine.
 * @param sessionId - the session whose surface this instance holds.
 * @param persistence - the versioned storage.
 * @param navigation - reads the session's live tab navigation records at write time.
 * @param takePrecedence - replace a surface the layout mirror restored, not just an absent one.
 * @returns a stop that cancels the pending writes and detaches the subscription.
 */
export function bindSurfacePersistence(
  instance: EngineStoreInstance<SidebarRightState, SidebarRightActions>,
  sessionId: string,
  persistence: SurfacePersistence,
  navigation?: (sessionId: string) => Readonly<Record<string, SidebarRightTabNavigation>>,
  takePrecedence = false,
): () => void {
  const restored = persistence.read(sessionId)
  if (restored !== undefined) {
    instance.store.update((draft) => {
      if (takePrecedence || draft.bySession[sessionId] === undefined) draft.bySession[sessionId] = restored.surface
    })
  }
  const sync = bindSurfaceSync(instance, sessionId, persistence)
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  // Subscribe through the engine source: persistence is plugin machinery over
  // the raw store, and the adoption path owns the instance's own subscription.
  const unsubscribe = instance.store.subscribe(() => {
    if (stopped) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      const surface = instance.getSnapshot().bySession[sessionId]
      if (surface !== undefined) {
        sync.mirror(persistence.write(sessionId, surface, navigation?.(sessionId) ?? {}))
      }
    }, PERSIST_DELAY_MS)
  })
  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    unsubscribe()
    sync.stop()
  }
  // A pruned session must not leave its surface behind: the framework clears a
  // dead scope's persisted state, so this session's stored entry goes with it.
  const engineClear = instance.clearPersisted
  instance.clearPersisted = () => {
    stop()
    persistence.clear(sessionId)
    engineClear()
  }
  return stop
}
