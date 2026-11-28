// @vitest-environment jsdom
import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
/** Sidebar presentation and tab subscriptions through the production slot renderer. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { SlotTestRuntime, type SlotView } from '@deepseek-ai/dsh-client-test-runtime'
import type { ShortcutCatalogEntry, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PaneId, SplitId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { dockPaneIds, getPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { apply, inject } from '../src/client/index.ts'
import { intentsFor } from '../src/client/shell/SidebarRight.tsx'
import { SeatLeaveReports } from '../src/client/shell/leave-report.ts'
import { GUIDE_KIND } from '../src/client/contract/seed.ts'
import { resolveRailOpen, SidebarRightRail } from '../src/client/rail.ts'
import { SURFACES_STORAGE_KEY } from '../src/client/surface-storage.ts'
import type { SidebarRightTabInfo, SidebarRightTabMenuOwnerProps } from '../src/client/contract/slots.ts'
import type { createSidebarRightStore } from '../src/client/stores.ts'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    'transient-view': { text: string }
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar-right.test.opener': { kind: 'single'; scope: 'session'; owner: { armed: boolean } }
  }
}

declare module '../src/client/contract/params.ts' {
  interface SidebarRightResourceParamsMap {
    test: { line?: number; x?: number }
  }
}

const SESSION = 's-test' as SessionId
const OTHER = 's-other' as SessionId
const runtimes: SlotTestRuntime[] = []
let getAnimationsDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  // The seat's stores restore their session's column from localStorage; a
  // previous test's column must not seed the next test's seat.
  localStorage.clear()
  getAnimationsDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getAnimations')
  Object.defineProperty(Element.prototype, 'getAnimations', { configurable: true, writable: true, value: () => [] })
})

afterEach(async () => {
  try {
    for (const runtime of runtimes.splice(0)) await runtime.dispose()
  } finally {
    vi.restoreAllMocks()
    if (getAnimationsDescriptor === undefined) Reflect.deleteProperty(Element.prototype, 'getAnimations')
    else Object.defineProperty(Element.prototype, 'getAnimations', getAnimationsDescriptor)
  }
})

/** Browser-owned animation completion controlled independently of the test clock. */
function transition(property = 'transform') {
  const done = Promise.withResolvers<Animation>()
  let state: AnimationPlayState = 'running'
  const animation = {
    transitionProperty: property,
    get playState() { return state },
    finished: done.promise,
  } as CSSTransition
  return {
    animation,
    finish: () => { state = 'finished'; done.resolve(animation) },
    cancel: () => { state = 'idle'; done.reject(new DOMException('Transition canceled', 'AbortError')) },
  }
}

async function mountSeat(viewportWidth = 1440, canShow = true, entryCount = 0, mobile = false, opener = false) {
  const runtime = await SlotTestRuntime.create()
  runtimes.push(runtime)
  const frame = { openRightbar: vi.fn(), closeRightbar: vi.fn(), setRightbar: vi.fn(), panelInfo: runtime.panelInfo }
  const pin = vi.fn<(address: string, signal: AbortSignal) => void>()
  runtime.ctx.provide('layout', frame as never)
  runtime.ctx.provide('resources', { pin } as never)
  // The merged plugin injects the shortcut registry; the seat reads only its
  // catalog for chrome hints, so an empty effective catalog serves the seat.
  const catalog = createSnapshotStore<readonly ShortcutCatalogEntry[]>([])
  runtime.ctx.provide('shortcuts', {
    runtime: 'web',
    register: () => () => {},
    // A stable snapshot: the hook compares by identity.
    catalog,
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.declare({
    'rightbar': { kind: 'single', scope: 'root' },
    'shell.overlay': { kind: 'list', scope: 'root' },
    'sidebar-right.test.opener': { kind: 'single', scope: 'session' },
  })
  await runtime.sessions.add({ id: SESSION })
  let reference = runtime.sessions.retainFor(runtime.ctx, SESSION, { source: 'mainView', facets: { conversation: true } })
  const feature = await runtime.mount({ inject: [...inject], apply })
  // The frame mounts the Conversation column before the right column, so a
  // Conversation component's mount effect runs before the seat's. The opener
  // stands in for one that opens a resource as soon as a seat is mounted — it
  // reads `mounted` the way a slot component reads its bound hook — and shows
  // only while the Conversation is selected, as the main panel does.
  const opened: string[] = []
  function OpenerMount() {
    const { mounted } = runtime.ctx.sidebarRight
    const seat = useSyncExternalStore(listener => mounted.subscribe(listener), () => mounted.getSnapshot())
    useEffect(() => {
      if (seat === undefined) return
      const address = `dsh-resource://file/session/s-test/arrival-${opened.length + 1}.txt`
      runtime.ctx.sidebarRight.openResource(address)
      opened.push(address)
    }, [seat])
    return null
  }
  function Opener({ usePanelInfo, armed }: PropsRuntime<'sidebar-right.test.opener'>) {
    const visible = usePanelInfo(info => info.activePanelId === null)
    return armed && visible ? <OpenerMount /> : null
  }
  let arm = (_armed: boolean): void => { throw new Error('mountSeat(opener = true) renders the opener') }
  let openerView: SlotView<'sidebar-right.test.opener'> | undefined
  if (opener) {
    await act(async () => { runtime.slots.register({ name: 'sidebar-right.test.opener' }, Opener) })
    const view = runtime.renderSlot('sidebar-right.test.opener', { armed: false }, { session: reference })
    openerView = view
    arm = (armed) => { view.update({ armed }) }
  }
  const bodies = new Map<string, SidebarRightTabInfo>()
  const titles = new Map<string, SidebarRightTabInfo>()
  const hooks = new Map<string, PropsRuntime<'sidebar.right.pane.tab'>['useTabInfo']>()
  let mounts = 0
  function Body(props: PropsRuntime<'sidebar.right.pane.tab'>) {
    const info = props.useTabInfo()
    const [instance] = useState(() => ++mounts)
    bodies.set(info.tab.id, info)
    hooks.set(info.tab.id, props.useTabInfo)
    expect(['tabInfo', 'tab', 'paneId', 'visible', 'navigation', 'signal', 'tabActions'].filter(key => key in props)).toEqual([])
    return <span data-tab-body={info.tab.id} data-instance={instance} data-revision={info.tab.navigation.revision} />
  }
  function Title({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
    const info = useTabInfo()
    titles.set(info.tab.id, info)
    return <span data-tab-title={info.tab.id}>{info.tab.title}</span>
  }
  await act(async () => {
    runtime.ctx.sidebarRightTabs.register({
      id: 'test/text', kind: 'text', priority: 'builtin', patterns: ['dsh-resource://file/**'],
      title: address => address.slice(address.lastIndexOf('/') + 1),
      guide: Array.from({ length: entryCount }, (_, order) => ({ id: String(order), order, title: () => 'Test', description: () => 'Test page' })),
    })
    // The files page carries no guide entry: it is the anchor a file open
    // lights, not a rail icon of its own (ui-sidebar-files owns it in the
    // shipped composition).
    if (!opener) runtime.ctx.sidebarRightTabs.register({
      id: 'test/files', kind: 'files', priority: 'builtin', patterns: ['sidebar://files'],
      title: () => 'Files',
    })
    runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'test/text' }, Body)
    runtime.slots.register({ name: 'sidebar.right.pane.tab.title', key: 'test/text' }, Title)
    runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'test/files' }, Body)
    runtime.slots.register({ name: 'sidebar.right.pane.tab.title', key: 'test/files' }, Title)
  })
  const view = runtime.renderSlot('rightbar', { width: 420, viewportWidth, canShow, mobile })
  const registerPage = (kind: string, multiple = false): void => {
    if (runtime.ctx.sidebarRightTabs.get(kind) !== undefined) return
    runtime.ctx.sidebarRightTabs.register({ id: `test/${kind}`, kind, multiple, title: () => kind })
    runtime.slots.register({ name: 'sidebar.right.pane.tab', key: `test/${kind}` }, Body)
  }
  const instance = runtime.storeOf('rightbar.session', reference) as ReturnType<ReturnType<typeof createSidebarRightStore>['create']>
  const controller = runtime.ctx.sidebarRight
  const layout = () => instance.getSnapshot().bySession[SESSION]!.layout
  const editorRecord = () => {
    const id = instance.getSnapshot().bySession[SESSION]?.editorTabId
    return id === undefined ? undefined : layout().tabs[id]
  }
  const open = (name = 'a.txt', options?: Parameters<typeof controller.openResource>[1]) => {
    act(() => { controller.openResource(`dsh-resource://file/session/s-test/${name}`, options) })
    // The file lands in the editor record; the files page takes the dock's
    // active slot (the anchor), so callers want the record, not `active()`.
    return editorRecord() ?? controller.active()!
  }
  const selectSession = (id: SessionId): SessionReference => {
    const next = runtime.sessions.retainFor(runtime.ctx, id, { source: 'mainView', facets: { conversation: true } })
    reference.release()
    reference = next
    return next
  }
  return {
    runtime, feature, controller, instance, actions: instance.actions, layout, editorRecord,
    open, selectSession, frame, pin, bodies, titles, hooks, view, arm, opened, registerPage, catalog,
    openerView: () => openerView!,
  }
}

it('keeps an openContent body and its navigation through tab and Session switches', async () => {
  const h = await mountSeat()
  act(() => { h.registerPage('transient-view') })
  act(() => { h.controller.openContent('transient-view', { text: 'In memory' }, { key: 'k' }) })
  const tab = h.controller.active()!
  const selector = `[data-tab-body="${tab.id}"]`
  const body = element(h.view.container, selector)
  act(() => { h.controller.openTab('guide') })
  expect(body.isConnected).toBe(true)
  await act(async () => { await h.runtime.sessions.add({ id: OTHER }) })
  act(() => { h.selectSession(OTHER) })
  expect(body.isConnected).toBe(true)
  act(() => { h.selectSession(SESSION) })
  act(() => { h.controller.focus(tab.id) })
  expect(element(h.view.container, selector)).toBe(body)
  expect(h.bodies.get(tab.id)?.tab.navigation.params).toEqual({ text: 'In memory' })
  act(() => { h.controller.close(tab.id) })
  expect(body.isConnected).toBe(false)
})

it('keeps duplicate Session Tabs independent and preserves a body through docking and float focus', async () => {
  const h = await mountSeat()
  await act(async () => {
    h.runtime.ctx.sidebarRightTabs.register({ id: 'test/shared', kind: 'shared', keepMounted: true, title: () => 'Shared' })
    h.runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'test/shared' }, () => <input data-page-input />)
  })
  act(() => { h.controller.openTab('shared') })
  const tab = h.controller.active()!
  const body = document.querySelector<HTMLInputElement>('[data-page-input]')!
  const cell = body.closest('[data-dockkit-host]')
  const close = vi.fn()
  h.runtime.ctx.effect(() => h.controller.registerCloseHandler('shared', close))
  act(() => { h.controller.openTab('shared', { replaceTab: tab.id, revealIfOpened: false }) })
  expect(close).not.toHaveBeenCalled()
  let otherPane: PaneId | undefined
  act(() => { otherPane = h.controller.split() })
  fireEvent.click(body)
  expect(h.controller.active()?.id).toBe(tab.id)
  expect(otherPane).toBeDefined()
  act(() => { h.controller.openTab('shared', { paneId: otherPane!, revealIfOpened: false, preferNewPane: true }) })
  expect(h.controller.tabsIn(SESSION).filter(tab => tab.kind === 'shared')).toHaveLength(2)
  const duplicate = h.controller.active()!
  expect(duplicate.id).not.toBe(tab.id)
  expect(document.querySelectorAll('[data-page-input]')).toHaveLength(2)
  act(() => { h.controller.close(duplicate.id) })
  act(() => { h.controller.float(tab.id) })
  expect(document.querySelector('[data-page-input]')).toBe(body)
  expect(body.closest('[data-dockkit-host]')).toBe(cell)
  const floating = h.controller.focusedTarget(body)!
  expect(floating.host).toBe('float')
  // Collapse through the rail gesture the Enpoi shell ships (its lit icon):
  // a store-only collapse leaves the rail's open intent standing and the seat
  // reopens the page, so the test drives the real collapse path.
  act(() => { h.controller.selectKind('shared') })
  expect(body.closest('[hidden]')).toBeNull()
  expect(body.closest('[aria-hidden="true"]')).toBeNull()
  act(() => { body.focus() })
  expect(h.controller.focusedTarget()?.tabId).toBe(tab.id)
  act(() => { h.controller.dock(floating.paneId) })
  expect(document.querySelector('[data-page-input]')).toBe(body)
  // Docking expands the collapsed column, which shows the same body.
  expect(h.controller.isExpanded()).toBe(true)
  expect(body.closest('[aria-hidden="true"]')).toBeNull()
  expect(body.closest('[data-dockkit-host]')).toBe(cell)
})

it('never detaches a retained page\'s embedded element across floating replacements, page opens, moves, and collapsing', async () => {
  const h = await mountSeat()
  // A Desktop browser page keeps its `webview` in the DOM; detaching it would reload the guest.
  const webview = document.createElement('webview')
  await act(async () => {
    h.runtime.ctx.sidebarRightTabs.register({ id: 'test/webapp', kind: 'webapp', keepMounted: true, title: () => 'Web app' })
    h.runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'test/webapp' },
      () => <div data-webview-host ref={(host) => { if (host !== null && !host.contains(webview)) host.append(webview) }} />)
    h.registerPage('files')
  })
  act(() => { h.controller.openTab('webapp') })
  const page = h.controller.active()!
  const parent = webview.parentElement
  expect(webview.isConnected).toBe(true)
  const observer = new MutationObserver(() => {})
  observer.observe(h.view.container, { childList: true, subtree: true })
  const detached = (): Node[] => observer.takeRecords()
    .flatMap(record => [...record.removedNodes]).filter(node => node === webview || node.contains(webview))
  const kept = (): void => {
    expect(detached()).toEqual([])
    expect(webview.isConnected).toBe(true)
    expect(webview.parentElement).toBe(parent)
  }

  // A floating tab is replaced in its panel by new content, then reveals content already open.
  const a = h.open('a.txt')
  act(() => { h.controller.float(a.id) })
  h.open('b.txt', { replaceTab: a.id })
  kept()
  const floating = h.controller.active()!
  h.open('c.txt')
  h.open('c.txt', { replaceTab: floating.id })
  kept()
  // A page opens from a docked target and from a floating one.
  act(() => { h.controller.openTabFromTarget('files', h.controller.commandTarget()!) })
  kept()
  const target = h.controller.focusedTarget(element(h.view.container, `[data-tab-body="${floating.id}"]`))!
  act(() => { h.controller.openTabFromTarget('files', target) })
  kept()
  // The page itself floats, docks, and moves to another pane.
  act(() => { h.controller.float(page.id) })
  kept()
  const float = h.layout().floats.find(id => getPane(h.layout(), id).tabs.includes(page.id))!
  act(() => { h.controller.dock(float) })
  kept()
  let other: PaneId | undefined
  act(() => { other = h.controller.split() })
  act(() => { h.actions.placeTab(SESSION, page.id, other!, 0) })
  expect(getPane(h.layout(), other!).tabs).toContain(page.id)
  kept()
  act(() => { h.controller.toggleExpanded() })
  expect(h.layout().expanded).toBe(false)
  act(() => { h.controller.toggleExpanded() })
  kept()
  observer.disconnect()
})

it('retains a collapsed Session Tab and remounts an unretained hidden body', async () => {
  const h = await mountSeat()
  let latest: SidebarRightTabInfo | undefined
  function Body(props: PropsRuntime<'sidebar.right.pane.tab'>) {
    latest = props.useTabInfo()
    return <input data-retention-parity />
  }
  await act(async () => {
    h.runtime.ctx.sidebarRightTabs.register({ id: 'test/retention', kind: 'retention', title: () => 'Retention' })
    h.runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'test/retention' }, Body)
  })
  act(() => { h.controller.openTab('retention') })
  const tab = h.controller.active()!
  const body = document.querySelector('[data-retention-parity]')!
  const signal = latest!.tab.signal
  act(() => { h.controller.toggleExpanded() })
  expect(body.isConnected).toBe(true)
  expect(latest!.sidebar.expanded).toBe(false)
  expect(latest!.tab.visible).toBe(false)
  act(() => { h.controller.toggleExpanded() })
  expect(document.querySelector('[data-retention-parity]')).toBe(body)
  act(() => { h.controller.openTab('guide') })
  expect(body.isConnected).toBe(false)
  expect(signal.aborted).toBe(false)
  act(() => { h.controller.focus(tab.id) })
  expect(document.querySelector('[data-retention-parity]')).not.toBe(body)
  expect(latest!.tab.signal).toBe(signal)
})

it('rebinds a restored Session Tab lifetime even when close and undo share one render', async () => {
  const h = await mountSeat()
  let lifetime: AbortSignal | undefined
  function Body(props: PropsRuntime<'sidebar.right.pane.tab'>) {
    lifetime = props.useTabInfo().tab.signal
    const [count, setCount] = useState(0)
    return <button data-restored-tab onClick={() => { setCount(value => value + 1) }}>{count}</button>
  }
  await act(async () => {
    h.runtime.ctx.sidebarRightTabs.register({ id: 'test/restored', kind: 'restored', keepMounted: true, title: () => 'Restored' })
    h.runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'test/restored' }, Body)
  })
  act(() => { h.controller.openTab('restored') })
  const tab = h.controller.active()!
  const original = document.querySelector('[data-restored-tab]')!
  const before = lifetime!
  fireEvent.click(original)
  act(() => { h.controller.close(tab.id); h.controller._undo() })
  expect(h.controller.active()?.id).toBe(tab.id)
  expect(before.aborted).toBe(true)
  expect(lifetime).not.toBe(before)
  expect(document.querySelector('[data-restored-tab]')).not.toBe(original)
  expect(original.isConnected).toBe(false)
  expect(document.querySelector('[data-restored-tab]')?.textContent).toBe('0')
})

function element(container: HTMLElement, selector: string): HTMLElement {
  const node = container.querySelector<HTMLElement>(selector)
  if (node === null) throw new Error(`expected ${selector}`)
  return node
}

describe('RightbarSeat presentation', () => {
  it('keeps the panel and its track through a global main panel switch', async () => {
    const h = await mountSeat()
    const record = h.open('retained.txt')
    const retained = h.layout()
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
    h.frame.openRightbar.mockClear()
    h.frame.closeRightbar.mockClear()
    act(() => { h.runtime.panelInfo.set({ activePanelId: 'other-panel' as MainPanelId }) })
    // The seat is not unmounted by the main-panel switch: the same panel node
    // stays open and the frame never sees a collapse it would have to undo.
    expect(element(h.view.container, '[data-sidebar-right-panel]')).toBe(panel)
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.frame.closeRightbar).not.toHaveBeenCalled()
    expect(h.frame.openRightbar).not.toHaveBeenCalled()
    expect(h.layout()).toBe(retained)
    act(() => { h.runtime.panelInfo.set({ activePanelId: null }) })
    expect(element(h.view.container, '[data-sidebar-right-panel]')).toBe(panel)
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.layout().tabs[record.id]).toBeDefined()
    expect(h.frame.closeRightbar).not.toHaveBeenCalled()
  })

  it('keeps the panel open when a host-restored surface arrives after the first collapsed paint', async () => {
    const h = await mountSeat(1440, true, 0)
    expect(h.layout().expanded).toBe(false)
    h.frame.closeRightbar.mockClear()
    // The host adoption lands as a store commit, after the seat's first paint
    // materialized the column collapsed with no rail intent recorded.
    act(() => { h.actions.setExpanded(SESSION, true) })
    expect(h.layout().expanded).toBe(true)
    expect(h.frame.closeRightbar).not.toHaveBeenCalled()
  })

  it('keeps a host-restored open surface on a fresh origin with no rail intent', async () => {
    // A fresh origin holds no rail record; the surface record is the
    // host-mirrored fact and arrives as the session's stored column. Its
    // `expanded: true` must stand until the operator records an intent.
    localStorage.setItem(SURFACES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sessions: {
        [SESSION]: {
          layout: {
            nodes: {
              pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' },
            },
            tabs: {
              tab1: { id: 'tab1', kind: 'text', contentId: 'sidebar://text', title: 'text' },
            },
            rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: true, mode: 'push',
          },
          minted: 2,
          navigation: { tab1: { address: 'sidebar://text', revision: 1 } },
          updatedAt: 1,
        },
      },
    }))
    const h = await mountSeat(1440, true, 1)
    // The rail recorded no intent, and the restored surface answered instead.
    expect(h.controller.rail.state.getSnapshot().open).toBeNull()
    expect(h.layout().expanded).toBe(true)
    expect(element(h.view.container, '[data-sidebar-right-panel]').hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.frame.closeRightbar).not.toHaveBeenCalled()
  })

  it('does not auto-open a host-restored desktop surface on the mobile seat', async () => {
    // Real seeding path: the versioned per-session surface record.
    localStorage.setItem(SURFACES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sessions: {
        [SESSION]: {
          layout: {
            nodes: {
              pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' },
            },
            tabs: {
              tab1: { id: 'tab1', kind: 'text', contentId: 'sidebar://text', title: 'text' },
            },
            rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: true, mode: 'push',
          },
          minted: 2,
          navigation: { tab1: { address: 'sidebar://text', revision: 1 } },
          updatedAt: 1,
        },
      },
    }))
    const h = await mountSeat(390, true, 1, true)
    // The host preference is still expanded, but compact paints the bar with
    // the panel closed; the preference is not rewritten.
    expect(h.layout().expanded).toBe(true)
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(false)
    expect(h.frame.openRightbar).not.toHaveBeenCalledWith(false, true)

    // The bar's explicit gesture opens the stored page without expanding (or
    // collapsing) the desktop surface; a second tap closes the presentation.
    act(() => { h.controller.selectCompactKind('text') })
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(panel.dataset['sidebarRightPanel']).toBe('fullscreen')
    expect(h.layout().expanded).toBe(true)
    expect(h.controller.rail.compactOpen.getSnapshot()).toBe(true)
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(false, true)
    act(() => { h.controller.selectCompactKind('text') })
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(false)
    expect(h.layout().expanded).toBe(true)
    expect(h.controller.rail.compactOpen.getSnapshot()).toBe(false)
    expect(h.frame.closeRightbar).toHaveBeenCalled()

    // Returning to the desktop frame restores the host's open preference; the
    // compact presentation never rewrote it.
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.layout().expanded).toBe(true)
    expect(Object.values(h.layout().tabs).some(tab => tab.kind === 'text')).toBe(true)
  })

  it('does not paint a host-restored expanded surface that arrives after the mobile first paint', async () => {
    localStorage.setItem(SURFACES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sessions: {
        [SESSION]: {
          layout: {
            nodes: {
              pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' },
            },
            tabs: {
              tab1: { id: 'tab1', kind: 'text', contentId: 'sidebar://text', title: 'text' },
            },
            rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: false, mode: 'push',
          },
          minted: 2,
          navigation: { tab1: { address: 'sidebar://text', revision: 1 } },
          updatedAt: 1,
        },
      },
    }))
    const h = await mountSeat(390, true, 1, true)
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(false)
    // The server/local adoption commits expanded:true after mount; compact
    // still starts from the bar and preserves the host value for desktop.
    act(() => { h.actions.setExpanded(SESSION, true) })
    expect(h.layout().expanded).toBe(true)
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(false)
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
  })

  it('keeps a compact-opened page closed when the desktop preference was closed', async () => {
    localStorage.setItem(SURFACES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sessions: {
        [SESSION]: {
          layout: {
            nodes: {
              pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1'], activeTabId: 'tab1' },
            },
            tabs: {
              tab1: { id: 'tab1', kind: 'text', contentId: 'sidebar://text', title: 'text' },
            },
            rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: false, mode: 'push',
          },
          minted: 2,
          navigation: { tab1: { address: 'sidebar://text', revision: 1 } },
          updatedAt: 1,
        },
      },
    }))
    const h = await mountSeat(390, true, 1, true)
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(false)
    act(() => { h.controller.selectCompactKind('text') })
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.layout().expanded).toBe(false)
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(false)
    expect(h.layout().expanded).toBe(false)
  })

  it('opens a stored open intent as the overlay when a normal push cannot fit', async () => {
    const h = await mountSeat(900, false, 1)
    // No surface exists yet and the rail state resolves open by default. The
    // missing normal column must not leave the panel collapsed.
    expect(h.layout().expanded).toBe(true)
    expect(element(h.view.container, '[data-sidebar-right-panel]').dataset['sidebarRightPanel']).toBe('fullscreen')
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(false, true)
  })

  it('opens the first rail item at mount and keeps the tab strip controls reachable', async () => {
    const h = await mountSeat(1440, true, 2)
    // With no explicit intent, the shipped first-load default is open: the
    // panel shows the first registered page kind without a click.
    const rail = element(h.view.container, '[data-sidebar-right-rail]')
    expect(rail.querySelectorAll('[data-sidebar-right-rail-item]')).toHaveLength(1)
    expect(h.layout().expanded).toBe(true)
    const initial = Object.values(h.layout().tabs)[0]!
    expect(initial.kind).toBe('text')
    expect(h.view.container.querySelector(`[data-dockkit-tab-close="${initial.id}"]`)).not.toBeNull()

    // A rail icon click collapses the panel; the rail stays.
    fireEvent.click(element(h.view.container, '[data-sidebar-right-rail-item="text"]'))
    expect(h.layout().expanded).toBe(false)
    expect(element(h.view.container, '[data-sidebar-right-rail]')).not.toBeNull()

    // Clicking it again reopens the same page, once.
    fireEvent.click(element(h.view.container, '[data-sidebar-right-rail-item="text"]'))
    expect(h.layout().expanded).toBe(true)
    expect(Object.values(h.layout().tabs).filter(tab => tab.kind === 'text')).toHaveLength(1)
  })

  it('names the on-screen Session before a Conversation opener acts in the commit that returns from a global panel', async () => {
    const h = await mountSeat(1440, true, 0, false, true)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(h.controller.mounted.getSnapshot()).toBe(SESSION)
    // Armed while the Session is already on screen: the ordinary case.
    act(() => { h.arm(true) })
    expect(h.opened).toHaveLength(1)
    expect(Object.values(h.layout().tabs).map(tab => tab.contentId)).toEqual(h.opened)
    // A global panel takes the Conversation's place and hides the Sidebar.
    act(() => { h.runtime.panelInfo.set({ activePanelId: 'other-panel' as MainPanelId }) })
    expect(element(h.view.container, '[data-sidebar-right-session]').hidden).toBe(true)
    expect(h.controller.mounted.getSnapshot()).toBeUndefined()
    // Returning names the Session before the Conversation renders, so the
    // opener's effect in that commit opens into the Session's store.
    act(() => { h.runtime.panelInfo.set({ activePanelId: null }) })
    expect(h.controller.mounted.getSnapshot()).toBe(SESSION)
    expect(h.opened).toHaveLength(2)
    expect(Object.values(h.layout().tabs).map(tab => tab.contentId)).toEqual(h.opened)
    // Enpoi opens a file resource in the editor pane and never makes it the
    // panel's active page; the open is the editor record beside the files anchor.
    const editorTabId = h.instance.getSnapshot().bySession[SESSION]?.editorTabId
    expect(editorTabId).toBeDefined()
    expect(editorTabId === undefined ? undefined : h.layout().tabs[editorTabId]?.contentId).toBe(h.opened[1])
    expect(errors.mock.calls.map(call => String(call[0])).filter(text => text.includes('slot entry crashed'))).toEqual([])
    expect(document.querySelector('[data-slot-error]')).toBeNull()
  })

  it('keeps the on-screen Session through its own store commits', async () => {
    const h = await mountSeat(1440, true, 0, false, true)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const published: (SessionId | undefined)[] = []
    const stop = h.controller.mounted.subscribe(() => { published.push(h.controller.mounted.getSnapshot()) })
    try {
      // The opener mounts in the commit that also carries a store commit of the
      // seat, and its effect runs before the seat's own effects.
      act(() => {
        h.actions.toggleExpanded(SESSION)
        h.arm(true)
      })
      expect(published).toEqual([])
      expect(h.opened).toHaveLength(1)
      expect(Object.values(h.layout().tabs).map(tab => tab.contentId)).toContain(h.opened[0])
      expect(errors.mock.calls.map(call => String(call[0])).filter(text => text.includes('slot entry crashed'))).toEqual([])
    } finally { stop() }
  })

  it('names the arriving Session before a Conversation opener acts in the commit that switches Sessions', async () => {
    const h = await mountSeat(1440, true, 0, false, true)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    // The opener holds its own reference, as the Conversation does for its Session.
    const conversation = h.runtime.sessions.retainFor(h.runtime.ctx, SESSION)
    act(() => { h.openerView().update({ armed: false }, { session: conversation }) })
    await act(async () => { await h.runtime.sessions.add({ id: OTHER }) })
    await act(async () => { h.selectSession(OTHER) })
    expect(h.controller.mounted.getSnapshot()).toBe(OTHER)
    // Switching back swaps the seats in the commit that mounts the opener: the
    // departing seat leaves, and the arriving one renders after the opener.
    await act(async () => {
      h.selectSession(SESSION)
      h.openerView().update({ armed: true }, { session: conversation })
    })
    expect(h.controller.mounted.getSnapshot()).toBe(SESSION)
    expect(h.opened).toHaveLength(1)
    expect(Object.values(h.layout().tabs).map(tab => tab.contentId)).toContain(h.opened[0])
    expect(errors.mock.calls.map(call => String(call[0])).filter(text => text.includes('slot entry crashed'))).toEqual([])
    conversation.release()
  })

  it('seeds the guide when no page kind offers a rail icon, protecting only a sole guide', async () => {
    const h = await mountSeat(1440, true, 0)
    expect(h.view.container.querySelectorAll('[data-sidebar-right-rail-item]')).toHaveLength(0)
    expect(h.layout().expanded).toBe(false)
    act(() => { h.controller.toggleExpanded() })
    const initial = Object.values(h.layout().tabs)[0]!
    expect(initial.kind).toBe('guide')
    expect(h.view.container.querySelectorAll('[data-dockkit-tab-close]')).toHaveLength(0)
    const before = h.layout()
    act(() => { h.controller.close(initial.id) })
    expect(h.layout()).toBe(before)
    fireEvent.contextMenu(element(h.view.container, '[data-dockkit-tab]'))
    expect(document.querySelector('[data-dockkit-tab-menu] [role^="menuitem"]')).toBeNull()
    expect(h.view.container.querySelector('[data-dockkit-add-tab]')).toBeNull()
  })

  it('draws the lit rail page, and brings it back as a fresh record after its tab closes', async () => {
    const h = await mountSeat(1440, true, 1)
    // One guide entry makes the store's default seed that entry's page; the
    // rail opens it at mount.
    expect(h.layout().expanded).toBe(true)
    const initial = Object.values(h.layout().tabs)[0]!
    expect(initial.kind).toBe('text')
    expect(h.view.container.querySelector(`[data-dockkit-tab-close="${initial.id}"]`)).not.toBeNull()
    act(() => { h.controller.close(initial.id) })
    // The rail's kind stays lit, so the panel draws that page again rather than
    // staying empty; the record is fresh.
    const reopened = Object.values(h.layout().tabs).find(tab => tab.kind === 'text')!
    expect(reopened.id).not.toBe(initial.id)
    expect(h.layout().expanded).toBe(true)
    // The guide stays available as the pane's second page.
    fireEvent.click(element(h.view.container, '[data-dockkit-add-tab]'))
    expect(Object.values(h.layout().tabs).some(tab => tab.kind === 'guide')).toBe(true)
    expect(h.view.container.querySelector('[data-dockkit-add-tab]')).toBeNull()
    const preview = h.open('ordinary.txt')
    expect(h.view.container.querySelector(`[data-dockkit-tab-close="${preview.id}"]`)).not.toBeNull()
    act(() => { h.controller.close(preview.id) })
    expect(h.layout().tabs[preview.id]).toBeUndefined()
  })

  it('offers close for a floating tab and docks it back into the pane', async () => {
    const h = await mountSeat()
    const floating = h.open('floating.txt')
    act(() => { h.controller.float(floating.id) })
    const paneId = getPane(h.layout(), h.layout().floats[0]!).id
    const close = document.querySelector<HTMLButtonElement>(`[data-dockkit-float-close="${paneId}"]`)
    expect(close).not.toBeNull()

    fireEvent.click(close!)

    expect(h.layout().tabs[floating.id]).toBeUndefined()
    expect(h.layout().floats).toHaveLength(0)
    // The files anchor keeps the docked pane occupied.
    expect(getPane(h.layout(), h.layout().rootId).tabs).toHaveLength(1)
    expect(h.layout().tabs[getPane(h.layout(), h.layout().rootId).tabs[0]!]?.kind).toBe('files')
  })

  it('keeps the panel mounted while collapsed and releases the frame on unmount', async () => {
    const h = await mountSeat()
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.getAttribute('aria-hidden')).toBe('true')
    expect(h.frame.closeRightbar).toHaveBeenCalled()
    h.open()
    expect(element(h.view.container, '[data-sidebar-right-panel]')).toBe(panel)
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
    await h.runtime.dispose()
    expect(h.frame.closeRightbar).toHaveBeenCalled()
  })

  it('mounts the editor pane at zero width before its first record and opens it on a file', async () => {
    const h = await mountSeat()
    // No editor tab: the pane is not mounted on a page that never shows it.
    expect(h.view.container.querySelector('[data-sidebar-right-editor]')).toBeNull()
    h.open()
    // The visible editor is exactly expanded && files && record.
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(parseFloat(editor.style.width)).toBeGreaterThan(0)
    expect(editor.querySelector('[data-tab-body]')).not.toBeNull()
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    // The panel box is the column's whole share; the pane and the tree split
    // it, so the box width is the same whether or not the preview is open.
    expect(parseFloat(panel.style.width)).toBe(420 - 44)
    // The operator's collapse closes the pane in the same commit; the pane
    // stays mounted so the reopen has a zero-width state to grow from.
    act(() => { h.controller.toggleExpanded() })
    expect(element(h.view.container, '[data-sidebar-right-editor]')).toBe(editor)
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(false)
    expect(parseFloat(editor.style.width)).toBe(0)
    act(() => { h.controller.toggleExpanded() })
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(parseFloat(editor.style.width)).toBeGreaterThan(0)
    expect(parseFloat(panel.style.width)).toBe(420 - 44)
  })

  it('opens and closes a file without touching the persisted rightbar width', async () => {
    const h = await mountSeat()
    h.frame.setRightbar.mockClear()
    const tab = h.open('a.txt')
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(parseFloat(editor.style.width)).toBeGreaterThan(0)
    // The preview is the operator's rail preference; opening it never rewrites
    // the outer column. Closing leaves the same preference for the reopen.
    expect(h.controller.rail.state.getSnapshot().editorWidth).toBe(420)
    act(() => { h.controller.close(tab.id) })
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
    h.open('b.txt')
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
    expect(h.controller.rail.state.getSnapshot().editorWidth).toBe(420)
  })

  it.each([
    [420, 211, false],
    [300, 256, true],
    [240, 196, true],
  ])('fits the %ipx panel box without negative widths', async (width, expected, single) => {
    const h = await mountSeat()
    h.view.update({ width, viewportWidth: 1525, canShow: true, mobile: false })
    h.open('a.txt')
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(parseFloat(panel.style.width)).toBe(width - 44)
    if (single) {
      // Below the 200px split preference the preview takes the whole box; the
      // tree waits behind the back control instead of leaving a 91px split.
      const editor = element(h.view.container, '[data-sidebar-right-editor]')
      expect(editor.hasAttribute('data-sidebar-right-editor-single')).toBe(true)
      expect(editor.style.width).toBe('100%')
      expect(element(editor, '[data-sidebar-right-file-back]')).toBeTruthy()
      expect(element(h.view.container, '[data-sidebar-right-body]').hasAttribute('data-sidebar-right-body-single')).toBe(true)
      expect(parseFloat(panel.style.width)).toBe(expected)
    } else {
      const editor = element(h.view.container, '[data-sidebar-right-editor]')
      expect(parseFloat(editor.style.width)).toBe(expected)
      // The 5px seam is the only other fixed child; the tree keeps its minimum.
      expect(width - 44 - 5 - expected).toBe(160)
    }
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
  })

  it('restores the preferred preview width when the panel widens', async () => {
    const h = await mountSeat()
    h.view.update({ width: 300, viewportWidth: 1525, canShow: true, mobile: false })
    h.open('a.txt')
    // A 300px outer column cannot give the 420px preference a useful split.
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(editor.hasAttribute('data-sidebar-right-editor-single')).toBe(true)
    const previewBody = element(editor, '[data-tab-body]')
    h.view.update({ width: 900, viewportWidth: 1525, canShow: true, mobile: false })
    // The 420px rail preference survived the single-pane draw and returns when
    // the box can split; the same document body stays mounted.
    expect(h.view.container.querySelector('[data-sidebar-right-file-push]')).toBeNull()
    expect(parseFloat(element(h.view.container, '[data-sidebar-right-editor]').style.width)).toBe(420)
    expect(element(h.view.container, '[data-sidebar-right-editor] [data-tab-body]')).toBe(previewBody)
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
  })

  it('does not widen when a delayed restored surface reveals a preview', async () => {
    // A host surface arrives after the first paint: the preview record exists,
    // but the column starts collapsed. Expanding it must not call the frame's
    // persisted-width setter.
    localStorage.setItem('dsh.client.sidebarRight.rail', JSON.stringify({ open: null, kind: 'files', editorWidth: 420 }))
    localStorage.setItem(SURFACES_STORAGE_KEY, JSON.stringify({
      version: 1,
      sessions: {
        [SESSION]: {
          layout: {
            nodes: {
              pane1: { kind: 'pane', id: 'pane1', host: 'dock', tabs: ['tab1', 'tab2'], activeTabId: 'tab1' },
            },
            tabs: {
              tab1: { id: 'tab1', kind: 'files', contentId: 'sidebar://files', title: 'Files' },
              tab2: {
                id: 'tab2', kind: 'text',
                contentId: 'dsh-resource://file/session/s-test/restored.txt', title: 'restored.txt',
              },
            },
            rootId: 'pane1', floats: [], activePaneId: 'pane1', expanded: false, mode: 'push',
          },
          minted: 3,
          editorTabId: 'tab2',
          navigation: { tab2: { address: 'dsh-resource://file/session/s-test/restored.txt', revision: 1 } },
          updatedAt: 1,
        },
      },
    }))
    const h = await mountSeat(1440, true, 0)
    expect(h.layout().expanded).toBe(false)
    h.frame.setRightbar.mockClear()
    act(() => { h.actions.setExpanded(SESSION, true) })
    expect(h.layout().expanded).toBe(true)
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(parseFloat(editor.style.width)).toBeGreaterThanOrEqual(0)
  })

  it('opens a tab action\'s file in the editor pane while the panel keeps its page', async () => {
    const h = await mountSeat(1440, true, 0)
    h.open('a.txt')
    act(() => { h.controller.selectKind(GUIDE_KIND) })
    const page = Object.values(h.layout().tabs).find(tab => tab.kind === GUIDE_KIND)!
    // The page's own action is how the file tree opens a row; it reports its
    // docked pane as an implicit placement, which must not replace the page.
    act(() => {
      h.controller.tabDomain.occurrence(SESSION, { id: page.id })
        .tabActions.openResource('dsh-resource://file/session/s-test/b.txt')
    })
    const b = Object.values(h.layout().tabs).find(tab => tab.title === 'b.txt')!
    expect(h.instance.getSnapshot().bySession[SESSION]?.editorTabId).toBe(b.id)
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(parseFloat(editor.style.width)).toBeGreaterThan(0)
    expect(element(h.view.container, '[data-sidebar-right-editor] [data-tab-body]').dataset['tabBody']).toBe(b.id)
    // The panel's own page still fills the panel body, not the file.
    expect(getPane(h.layout(), h.layout().activePaneId).activeTabId).toBe(page.id)
    expect(element(h.view.container, '[data-sidebar-right-body]')).not.toBe(editor)
  })

  it('focuses the files tab in the rail for any file open, whatever page was lit', async () => {
    const h = await mountSeat(1440, true, 1)
    // One guide entry made the viewer page the lit one before the file open.
    const page = Object.values(h.layout().tabs).find(tab => tab.kind === 'text')!
    expect(getPane(h.layout(), h.layout().activePaneId).activeTabId).toBe(page.id)
    h.open('b.txt')
    expect(h.controller.rail.state.getSnapshot().kind).toBe('files')
    expect(h.layout().expanded).toBe(true)
    // The tree (the files page) is the visible anchor; the file draws beside it.
    const files = Object.values(h.layout().tabs).find(tab => tab.kind === 'files')!
    expect(getPane(h.layout(), h.layout().activePaneId).activeTabId).toBe(files.id)
    const file = h.editorRecord()!
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(element(editor, '[data-tab-body]').dataset['tabBody']).toBe(file.id)
    // The dock's own pane never mounts a second copy of the record.
    expect(element(h.view.container, '[data-sidebar-right-body]').querySelector(`[data-tab-body="${file.id}"]`)).toBeNull()
  })

  it('opens a panel-placement resource as the panel page with no editor pane', async () => {
    const h = await mountSeat(1440, true, 0)
    await act(async () => {
      h.runtime.ctx.sidebarRightTabs.register({
        id: 'test/session-view', kind: 'sessionview', priority: 'builtin',
        patterns: ['dsh-resource://test/session/**'], opensIn: 'panel', title: () => 'session view',
      })
    })
    act(() => { h.controller.selectKind(GUIDE_KIND) })
    act(() => { h.controller.openResource('dsh-resource://test/session/s-test/child') })
    const tab = h.controller.active()!
    expect(tab.kind).toBe('sessionview')
    expect(h.instance.getSnapshot().bySession[SESSION]?.editorTabId).toBeUndefined()
    expect(element(h.view.container, '[data-sidebar-right-editor]').hasAttribute('data-sidebar-right-editor-open')).toBe(false)
  })

  it('collapses the editor pane when the rail switches away from files and re-reveals it on return', async () => {
    const h = await mountSeat(1440, true, 1)
    h.open('a.txt')
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(parseFloat(editor.style.width)).toBeGreaterThan(0)
    // Any other rail tab closes the pane in the same commit; the tree stays.
    act(() => { h.controller.selectKind('text') })
    expect(editor.hasAttribute('data-sidebar-right-editor-open')).toBe(false)
    expect(parseFloat(editor.style.width)).toBe(0)
    expect(element(h.view.container, '[data-sidebar-right-body]')).toBeTruthy()
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    // Returning to files re-reveals the same record.
    act(() => { h.controller.selectKind('files') })
    const reopened = element(h.view.container, '[data-sidebar-right-editor]')
    expect(reopened.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(parseFloat(reopened.style.width)).toBeGreaterThan(0)
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
  })

  it('keeps a divider drag preference in the rail, never the outer column', async () => {
    const h = await mountSeat()
    h.open('a.txt')
    const divider = element(h.view.container, '[data-sidebar-right-editor-divider]')
    const capture = vi.fn()
    Object.defineProperty(divider, 'setPointerCapture', { configurable: true, value: capture })
    Object.defineProperty(divider, 'releasePointerCapture', { configurable: true, value: vi.fn() })
    act(() => {
      fireEvent.pointerDown(divider, { button: 0, pointerId: 1, clientX: 400 })
      fireEvent.pointerMove(divider, { pointerId: 1, clientX: 350 })
      fireEvent.pointerUp(divider, { pointerId: 1, clientX: 350 })
    })
    expect(capture).toHaveBeenCalledWith(1)
    // The 50px left drag lands on the 200px preferred floor; the outer column
    // is untouched and the renderer still fits it to the panel box.
    expect(h.controller.rail.state.getSnapshot().editorWidth).toBe(200)
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
    expect(parseFloat(element(h.view.container, '[data-sidebar-right-editor]').style.width)).toBe(200)
  })

  it('keeps the editor divider interactive only while the pane is open', async () => {
    const h = await mountSeat()
    expect(h.view.container.querySelector('[data-sidebar-right-editor-divider]')).toBeNull()
    h.open()
    const divider = element(h.view.container, '[data-sidebar-right-editor-divider]')
    expect(divider.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(divider.hasAttribute('data-sidebar-right-editor-live')).toBe(true)
    // Collapsing the column closes the pane; its seam is no longer a drag target.
    act(() => { h.controller.toggleExpanded() })
    expect(element(h.view.container, '[data-sidebar-right-editor-divider]')).toBe(divider)
    expect(divider.hasAttribute('data-sidebar-right-editor-open')).toBe(false)
    expect(divider.hasAttribute('data-sidebar-right-editor-live')).toBe(false)
    act(() => { h.controller.toggleExpanded() })
    expect(divider.hasAttribute('data-sidebar-right-editor-open')).toBe(true)
    expect(divider.hasAttribute('data-sidebar-right-editor-live')).toBe(true)
  })

  it('reopens the lit page while the rail records an open intent, and folds when it records a close', async () => {
    const h = await mountSeat(1440, true, 1)
    // The rail is the open/close control: a surface collapsed behind its back
    // is reopened on the next commit, because the intent still says open.
    act(() => { h.actions.setExpanded(SESSION, false) })
    expect(h.layout().expanded).toBe(true)
    act(() => { h.controller.rail.setOpen(false) })
    expect(h.layout().expanded).toBe(false)
  })

  it('opens a session the seat has never drawn without reporting a collapse first', async () => {
    const h = await mountSeat(1440, true, 1)
    h.open('kept.txt')
    await h.runtime.sessions.add({ id: OTHER })
    h.frame.closeRightbar.mockClear()
    let otherRef!: SessionReference
    act(() => { otherRef = h.selectSession(OTHER) })
    const other = h.runtime.storeOf('rightbar.session', otherRef) as ReturnType<ReturnType<typeof createSidebarRightStore>['create']>
    // The target materializes expanded with the lit page in the same frame, so
    // the frame never learns a collapse it would have to take back.
    expect(other.getSnapshot().bySession[OTHER]?.layout.expanded).toBe(true)
    expect(h.frame.closeRightbar).not.toHaveBeenCalled()
    expect(element(h.view.container, '[data-sidebar-right-panel]').hasAttribute('data-sidebar-right-open')).toBe(true)
  })

  it('fills fullscreen as a single preview and restores the split on exit', async () => {
    const h = await mountSeat()
    const tab = h.open()
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    const files = Object.values(h.layout().tabs).find(entry => entry.kind === 'files')!
    const wideWidth = panel.style.width
    expect(parseFloat(wideWidth)).toBeGreaterThan(0)
    expect(element(h.view.container, '[data-sidebar-right-body] [data-tab-body]').dataset['tabBody']).toBe(files.id)
    const previewBody = element(h.view.container, '[data-sidebar-right-editor] [data-tab-body]')
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(h.layout().mode).toBe('fullscreen')
    // The merged sheet keeps the panel absolute (it is not the fork's
    // `position: fixed; inset: 0` box), so `100%` would size to the right
    // column, not the viewport. The viewport width plus one pixel also puts the
    // left edge past the frame's clip, hiding the first column's divider seam.
    // (jsdom normalizes the sum order.)
    expect(panel.style.width).toBe('calc(1px + 100vw)')
    expect(panel.dataset['sidebarRightPanel']).toBe('fullscreen')
    // Fullscreen gives the document the whole panel; the dock tree and every
    // other tab remain in the layout behind the back control.
    expect(element(h.view.container, '[data-sidebar-right-file-body] [data-tab-body]').dataset['tabBody']).toBe(tab.id)
    expect(element(h.view.container, '[data-sidebar-right-editor] [data-tab-body]')).toBe(previewBody)
    expect(element(h.view.container, '[data-sidebar-right-body]').hasAttribute('data-sidebar-right-body-single')).toBe(true)
    expect(h.layout().tabs[files.id]).toBeDefined()
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, true)
    expect(h.bodies.get(tab.id)?.sidebar).toEqual({ expanded: true, fullscreen: true })
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(panel.style.width).toBe(wideWidth)
    expect(element(h.view.container, '[data-sidebar-right-body] [data-tab-body]').dataset['tabBody']).toBe(files.id)
    const editor = element(h.view.container, '[data-sidebar-right-editor]')
    expect(element(editor, '[data-tab-body]').dataset['tabBody']).toBe(tab.id)
    expect(element(editor, '[data-tab-body]')).toBe(previewBody)
    expect(parseFloat(editor.style.width)).toBe(211)
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
    act(() => { h.controller.toggleExpanded() })
    expect(h.layout().expanded).toBe(false)
    expect(h.frame.closeRightbar).toHaveBeenCalled()
  })

  it('returns from a fullscreen preview to the dock without losing tabs and reopens it', async () => {
    const h = await mountSeat()
    const file = h.open('a.txt')
    const files = Object.values(h.layout().tabs).find(entry => entry.kind === 'files')!
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(element(h.view.container, '[data-sidebar-right-file-push]')).toBeTruthy()
    fireEvent.click(element(h.view.container, '[data-sidebar-right-file-back]'))
    expect(h.instance.getSnapshot().bySession[SESSION]?.editorTabId).toBeUndefined()
    expect(h.view.container.querySelector('[data-sidebar-right-file-push]')).toBeNull()
    expect(element(h.view.container, '[data-sidebar-right-body] [data-tab-body]').dataset['tabBody']).toBe(files.id)
    expect(h.layout().tabs[file.id]).toBeDefined()
    // The tree row reopens the same document record; the panel returns to the
    // single fullscreen preview rather than creating or losing a tab.
    const again = h.open('a.txt')
    expect(again.id).toBe(file.id)
    expect(element(h.view.container, '[data-sidebar-right-file-body] [data-tab-body]').dataset['tabBody']).toBe(file.id)
  })

  it('derives narrow fullscreen without recording mode and returns to normal when widened', async () => {
    const h = await mountSeat(767, false)
    const record = h.open()
    expect(h.layout().mode).toBe('push')
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(false, true)
    // The narrow frame cannot show, so the lit files page waited; widening
    // seats it beside the document record, which survives untouched.
    h.view.update({ width: 420, viewportWidth: 768, canShow: true, mobile: false })
    expect(h.layout().tabs[record.id]).toBeDefined()
    const files = Object.values(h.layout().tabs).find(tab => tab.kind === 'files')!
    expect(element(h.view.container, '[data-sidebar-right-body] [data-tab-body]').dataset['tabBody']).toBe(files.id)
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
  })

  it('closes on a forced fullscreen exit and stays closed when widened', async () => {
    const h = await mountSeat(500, false)
    const record = h.open()
    const signal = h.bodies.get(record.id)!.tab.signal
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(h.layout().expanded).toBe(false)
    expect(h.layout().mode).toBe('push')
    expect(h.controller.rail.state.getSnapshot().open).toBe(false)
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    // The operator closed a forced overlay; growth must not reopen it.
    expect(h.layout().expanded).toBe(false)
    expect(h.layout().tabs[record.id]).toBeDefined()
    expect(signal.aborted).toBe(false)
  })

  it('applies the automatic fullscreen rule of the width it renders at to the fullscreen command', async () => {
    const h = await mountSeat()
    h.open()
    // Narrowed below the automatic fullscreen width, the command closes the panel.
    h.view.update({ width: 420, viewportWidth: 700, canShow: false, mobile: false })
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(h.layout().expanded).toBe(false)
    expect(h.layout().mode).toBe('push')
    // Widened again, the command switches the recorded mode.
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    act(() => { h.controller.toggleExpanded() })
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(h.layout().expanded).toBe(true)
    expect(h.layout().mode).toBe('fullscreen')
  })

  it('preserves manual fullscreen through narrow and wide viewport changes', async () => {
    const h = await mountSeat()
    h.open()
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    const stored = h.instance.getSnapshot()
    h.view.update({ width: 420, viewportWidth: 500, canShow: false, mobile: false })
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(false, true)
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, true)
    expect(h.instance.getSnapshot()).toBe(stored)
  })

  it('falls back to overlay when a normal panel cannot fit, keeps its records, and returns to push on growth', async () => {
    const h = await mountSeat()
    const record = h.open()
    const signal = h.bodies.get(record.id)!.tab.signal
    // A failed push reports no normal width; the overlay still fills the panel.
    h.view.update({ width: 0, viewportWidth: 900, canShow: false, mobile: false })
    // The room rule takes the fullscreen overlay instead of collapsing the
    // panel or resetting the saved push mode; the record and dock tabs survive.
    expect(h.layout().expanded).toBe(true)
    expect(h.layout().mode).toBe('push')
    expect(element(h.view.container, '[data-sidebar-right-panel]').dataset['sidebarRightPanel']).toBe('fullscreen')
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(false, true)
    expect(h.layout().tabs[record.id]).toBeDefined()
    expect(signal.aborted).toBe(false)
    h.view.update({ width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    // Growth returns the same expanded surface to its normal push split.
    expect(h.layout().expanded).toBe(true)
    expect(element(h.view.container, '[data-sidebar-right-panel]').dataset['sidebarRightPanel']).toBe('push')
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
    expect(h.layout().tabs[record.id]).toBeDefined()
    expect(Object.values(h.layout().tabs).some(tab => tab.kind === 'files')).toBe(true)
    expect(signal.aborted).toBe(false)
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
  })
})

describe('RightbarSeat fullscreen entry', () => {
  it('retains the previous report until its transform finishes, then leaves the track in place on exit', async () => {
    const h = await mountSeat()
    act(() => { h.actions.setMode(SESSION, 'fullscreen') })
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    const slide = transition()
    const unrelated = transition('opacity')
    vi.spyOn(panel, 'getAnimations').mockReturnValue([slide.animation, unrelated.animation])
    h.frame.closeRightbar.mockClear()
    h.open()
    expect(panel.hasAttribute('data-sidebar-right-open')).toBe(true)
    expect(panel.dataset['sidebarRightPanel']).toBe('fullscreen')
    expect(h.frame.openRightbar).not.toHaveBeenCalled()
    expect(h.frame.closeRightbar).not.toHaveBeenCalled()
    await act(async () => { slide.finish(); await slide.animation.finished })
    expect(h.frame.openRightbar).toHaveBeenCalledExactlyOnceWith(true, true)
    fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
    unrelated.finish()
  })

  it('reports immediately without a transform transition, including zero-duration and reduced-motion entry', async () => {
    const h = await mountSeat()
    act(() => { h.actions.setMode(SESSION, 'fullscreen') })
    const unrelated = transition('opacity')
    const ended = transition()
    ended.finish()
    vi.spyOn(element(h.view.container, '[data-sidebar-right-panel]'), 'getAnimations')
      .mockReturnValue([unrelated.animation, ended.animation])
    h.open()
    // The file record and the lit files page commit separately, so the report
    // lands at least once without waiting for any transition.
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, true)
    unrelated.finish()
  })

  it('reports when reduced motion cancels the entering transition', async () => {
    const h = await mountSeat(767, false)
    const slide = transition()
    vi.spyOn(element(h.view.container, '[data-sidebar-right-panel]'), 'getAnimations').mockReturnValue([slide.animation])
    h.open()
    expect(h.frame.openRightbar).not.toHaveBeenCalled()
    await act(async () => { slide.cancel(); await Promise.allSettled([slide.animation.finished]) })
    expect(h.frame.openRightbar).toHaveBeenCalledExactlyOnceWith(false, true)
  })

  it('waits for a replacement transform after cancellation', async () => {
    const h = await mountSeat(767, false)
    const first = transition()
    const replacement = transition()
    const animations = vi.spyOn(element(h.view.container, '[data-sidebar-right-panel]'), 'getAnimations')
      .mockReturnValue([first.animation])
    h.open()
    animations.mockReturnValue([replacement.animation])
    await act(async () => { first.cancel(); await Promise.allSettled([first.animation.finished]) })
    expect(h.frame.openRightbar).not.toHaveBeenCalled()
    await act(async () => { replacement.finish(); await replacement.animation.finished })
    expect(h.frame.openRightbar).toHaveBeenCalledExactlyOnceWith(false, true)
  })

  it.each(['close', 'push', 'session', 'unmount'])('ignores a late completion after %s', async (change) => {
    const h = await mountSeat()
    act(() => { h.actions.setMode(SESSION, 'fullscreen') })
    const slide = transition()
    vi.spyOn(element(h.view.container, '[data-sidebar-right-panel]'), 'getAnimations').mockReturnValue([slide.animation])
    h.open()
    expect(h.frame.openRightbar).not.toHaveBeenCalled()
    if (change === 'close') act(() => { h.controller.toggleExpanded() })
    else if (change === 'push') fireEvent.click(element(h.view.container, '[data-sidebar-right-mode]'))
    else if (change === 'session') {
      await h.runtime.sessions.add({ id: OTHER })
      act(() => { h.selectSession(OTHER) })
      act(() => { h.controller.openResource('dsh-resource://file/session/s-other/b.txt') })
    } else await h.runtime.dispose()
    const openCalls = [...h.frame.openRightbar.mock.calls]
    const closeCalls = h.frame.closeRightbar.mock.calls.length
    await act(async () => { slide.finish(); await slide.animation.finished })
    expect(h.frame.openRightbar.mock.calls).toEqual(openCalls)
    expect(h.frame.closeRightbar).toHaveBeenCalledTimes(closeCalls)
  })

  it('uses the current viewport report when entry crosses the fullscreen breakpoint', async () => {
    const h = await mountSeat()
    act(() => { h.actions.setMode(SESSION, 'fullscreen') })
    const slide = transition()
    vi.spyOn(element(h.view.container, '[data-sidebar-right-panel]'), 'getAnimations').mockReturnValue([slide.animation])
    h.open()
    h.view.update({ width: 420, viewportWidth: 500, canShow: false, mobile: false })
    expect(h.frame.openRightbar).not.toHaveBeenCalled()
    await act(async () => { slide.finish(); await slide.animation.finished })
    expect(h.frame.openRightbar).toHaveBeenCalledExactlyOnceWith(false, true)
  })

  it('does not delay normal presentation behind its slide', async () => {
    const h = await mountSeat()
    const slide = transition()
    const animations = vi.spyOn(element(h.view.container, '[data-sidebar-right-panel]'), 'getAnimations')
      .mockReturnValue([slide.animation])
    h.open()
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(true, false)
    expect(animations).not.toHaveBeenCalled()
    slide.finish()
  })
})

describe('slot-owned useTabInfo', () => {
  it('updates body and title navigation with no layout commit and retains the bound hook', async () => {
    const h = await mountSeat()
    const tab = h.open('a.txt', { params: { line: 3 } })
    const stored = h.instance.getSnapshot()
    const hook = h.hooks.get(tab.id)
    const signal = h.bodies.get(tab.id)!.tab.signal
    act(() => { h.controller.tabDomain.navigate(SESSION, tab.id, { address: tab.contentId, params: { line: 7 } }) })
    expect(h.instance.getSnapshot()).toBe(stored)
    expect(h.hooks.get(tab.id)).toBe(hook)
    expect(h.bodies.get(tab.id)?.tab.navigation).toEqual({ address: tab.contentId, params: { line: 7 }, revision: 2 })
    expect(h.titles.get(tab.id)?.tab.navigation).toBe(h.bodies.get(tab.id)?.tab.navigation)
    expect(h.bodies.get(tab.id)?.tab.signal).toBe(signal)
    expect(element(h.view.container, '[data-tab-body]').dataset['revision']).toBe('2')
  })

  it('isolates same-kind record state and reports inactive titles, hiding, floating and docking', async () => {
    const h = await mountSeat()
    const a = h.open('a.txt')
    const files = Object.values(h.layout().tabs).find(tab => tab.kind === 'files')!
    // The editor's newest open does not steal the panel's anchor page.
    h.open('b.txt')
    const b = h.editorRecord()!
    const bodyPanel = element(h.view.container, '[data-sidebar-right-body] [data-tab-body]')
    const bodyB = element(h.view.container, '[data-sidebar-right-editor] [data-tab-body]')
    expect(bodyPanel.dataset['tabBody']).toBe(files.id)
    expect(bodyB.dataset['tabBody']).toBe(b.id)
    expect(bodyPanel.dataset['instance']).not.toBe(bodyB.dataset['instance'])
    // The first record is dormant behind the editor's newest open: it draws
    // nowhere, while its title still reports it.
    expect(h.view.container.querySelector(`[data-tab-body="${a.id}"]`)).toBeNull()
    expect(h.titles.get(b.id)?.tab.visible).toBe(true)
    const signal = h.bodies.get(files.id)!.tab.signal
    act(() => { h.controller.toggleExpanded() })
    expect(h.titles.get(files.id)?.tab.visible).toBe(false)
    expect(element(h.view.container, '[data-sidebar-right-body] [data-tab-body]')).toBe(bodyPanel)
    expect(signal.aborted).toBe(false)
    // Floating the dormant record gives it a surface of its own, isolated from
    // the panel's drawn page.
    act(() => { h.controller.float(a.id) })
    expect(h.bodies.get(a.id)?.tab.visible).toBe(true)
    const paneId = h.bodies.get(a.id)!.panel.id
    expect(h.layout().floats).toContain(paneId)
    expect(h.bodies.get(a.id)?.panel).toEqual({ id: paneId, isFloating: true })
    expect(h.titles.get(a.id)?.panel).toEqual({ id: paneId, isFloating: true })
    expect(h.bodies.get(a.id)?.tab.id).toBe(a.id)
    act(() => { h.controller.dock(paneId) })
    expect(h.layout().floats).toHaveLength(0)
    expect(h.bodies.get(files.id)?.tab.signal).toBe(signal)
  })

  it('keeps session records and navigation while unmounted, aborting only removal and plugin unload', async () => {
    const h = await mountSeat()
    const own = h.open()
    const info = h.bodies.get(own.id)!
    const stored = h.instance.getSnapshot()
    await h.runtime.sessions.add({ id: OTHER })
    expect(h.instance.getSnapshot()).toBe(stored)
    expect(info.tab.signal.aborted).toBe(false)
    let otherRef!: SessionReference
    act(() => { otherRef = h.selectSession(OTHER) })
    act(() => { h.controller.openResource('dsh-resource://file/session/s-other/other.txt', { params: { line: 9 } }) })
    const otherStore = h.runtime.storeOf('rightbar.session', otherRef) as ReturnType<ReturnType<typeof createSidebarRightStore>['create']>
    const otherSurface = otherStore.getSnapshot().bySession[OTHER]!
    const otherTab = otherSurface.layout.tabs[otherSurface.editorTabId!]!
    expect(otherTab.title).toBe('other.txt')
    const otherInfo = h.bodies.get(otherTab.id)!
    expect(otherInfo.tab.signal).not.toBe(info.tab.signal)
    act(() => { info.tab.actions.openResource('dsh-resource://file/session/s-test/b.txt') })
    expect(Object.values(h.layout().tabs).map(tab => tab.title)).toContain('b.txt')
    // The other session's record kept its navigation while this one opened.
    expect(otherStore.getSnapshot().bySession[OTHER]!.editorTabId).toBe(otherTab.id)
    expect(h.bodies.get(otherTab.id)?.tab.navigation.params).toEqual({ line: 9 })
    act(() => { info.tab.actions.close() })
    expect(info.tab.signal.aborted).toBe(true)
    expect(otherInfo.tab.signal.aborted).toBe(false)
    const remaining = h.bodies.get(otherTab.id)!
    expect(remaining.tab.navigation.revision).toBe(1)
    await h.feature.dispose()
    expect(remaining.tab.signal.aborted).toBe(true)
    expect(otherInfo.tab.signal.aborted).toBe(true)
    expect(h.runtime.ctx.get('sidebarRight')).toBeUndefined()
  })

  it('updates guide replacements through the same hook and lists guide boxes as rail icons', async () => {
    const h = await mountSeat()
    // The first expansion seeds the guide the replacement renders over.
    act(() => { h.controller.toggleExpanded() })
    let captured: SidebarRightTabInfo | undefined
    await act(async () => {
      h.runtime.ctx.sidebarRightTabs.register({
        id: 'test/plain', kind: 'plain', title: () => 'Plain',
      })
    })
    await act(async () => {
      h.runtime.slots.register({ name: 'sidebar.right.tab.guide', select: () => true },
        ({ useTabInfo }: PropsRuntime<'sidebar.right.tab.guide'>) => {
          captured = useTabInfo()
          return <span data-guide-replacement={captured.tab.navigation.revision} />
        })
    })
    expect(h.view.container.querySelector('[data-sidebar-right-guide]')).toBeNull()
    expect(captured?.tab.kind).toBe('guide')
    act(() => { h.controller.openTab('guide') })
    const stored = h.instance.getSnapshot()
    const guide = h.controller.active()!
    act(() => { h.controller.tabDomain.navigate(SESSION, guide.id, { address: guide.contentId, params: undefined }) })
    expect(h.instance.getSnapshot()).toBe(stored)
    expect(captured?.tab.navigation.revision).toBe(2)
    expect(element(h.view.container, '[data-guide-replacement]').dataset['guideReplacement']).toBe('2')
    expect(captured?.sidebar.expanded).toBe(true)
    // A guide-bearing type is a page the rail stands for: its icon appears and
    // the rail opens that page.
    await act(async () => {
      h.runtime.ctx.sidebarRightTabs.register({
        id: 'test/archive', kind: 'archive', title: () => 'Archive',
        guide: [{ id: 'archive', order: 1, title: () => 'Archive' }],
      })
    })
    expect(h.view.container.querySelector('[data-sidebar-right-rail-item="archive"]')).not.toBeNull()
  })

  it('follows type replacement and returns to the builtin when it leaves', async () => {
    const h = await mountSeat()
    h.open()
    let release = () => {}
    await act(async () => {
      release = h.runtime.ctx.sidebarRightTabs.register({ id: 'extension/text', kind: 'text', title: () => 'Extension' })
      h.runtime.slots.register({ name: 'sidebar.right.pane.tab', key: 'extension/text' },
        ({ useTabInfo }: PropsRuntime<'sidebar.right.pane.tab'>) => <b data-extension>{useTabInfo().tab.title}</b>)
    })
    expect(element(h.view.container, '[data-extension]').textContent).toBe('a.txt')
    await act(async () => { release() })
    expect(h.view.container.querySelector('[data-extension]')).toBeNull()
    expect(h.view.container.querySelector('[data-tab-body]')).not.toBeNull()
  })

  it('renders unavailable kinds and keeps menu tab/dismiss arguments', async () => {
    const h = await mountSeat()
    let menu: SidebarRightTabMenuOwnerProps | undefined
    await act(async () => {
      h.runtime.slots.register({ name: 'sidebar.right.tab.menu.item', id: 'test' },
        (props: PropsRuntime<'sidebar.right.tab.menu.item'>) => { menu = props; return null })
      h.actions.openContent(SESSION, { kind: 'missing', contentId: 'missing://content', title: 'Missing' }, () => {})
    })
    expect(h.view.container.querySelector('[data-sidebar-right-unavailable]')).not.toBeNull()
    const chip = element(h.view.container, '[data-dockkit-tab]')
    h.runtime.renderSlot('shell.overlay', {})
    fireEvent.contextMenu(chip)
    await waitFor(() => { expect(menu).toBeDefined() })
    expect(menu?.tab.id).toBe(chip.getAttribute('data-dockkit-tab'))
    act(() => { menu?.dismiss() })
    expect(document.querySelector('[data-dockkit-tab-menu]')).toBeNull()
  })

  it('advertises configured pane and page-close controls', async () => {
    const h = await mountSeat()
    const entry = (id: string): ShortcutCatalogEntry => ({ id: id as ShortcutCommandId,
      label: id, aliases: [], binding: null, modified: true, conflicts: [], issue: null,
      keys: ['Ctrl', 'G'], aria: 'Control+G' })
    act(() => {
      h.catalog.set(['page.close', 'pane.fullscreen.toggle', 'sidebar.right.toggle'].map(entry))
      h.controller.toggleExpanded()
    })
    for (const selector of ['[data-sidebar-right-mode]']) {
      expect(element(h.view.container, selector).getAttribute('aria-keyshortcuts')).toBe('Control+G')
    }
  })

  it('hides split controls at two panes and adds a guide only to a pane without one', async () => {
    const h = await mountSeat()
    // Expanding first seeds the left pane's guide; only the right pane will lack one.
    act(() => { h.controller.toggleExpanded() })
    h.open()
    const splitButtons = () => h.view.container.querySelectorAll<HTMLButtonElement>('[data-dockkit-split-button]')
    expect(splitButtons()).toHaveLength(1)
    act(() => { h.controller.split() })
    expect(dockPaneIds(h.layout())).toHaveLength(2)
    const stored = h.instance.getSnapshot()
    act(() => { expect(h.controller.split()).toBeUndefined() })
    expect(h.instance.getSnapshot()).toBe(stored)
    expect(splitButtons()).toHaveLength(0)
    const right = dockPaneIds(h.layout())[1]!
    h.open('right.txt', { paneId: right })
    const guide = getPane(h.layout(), right).tabs.find(id => h.layout().tabs[id]?.kind === 'guide')!
    act(() => { h.actions.closeTab(SESSION, guide) })
    const add = element(h.view.container, '[data-dockkit-add-tab]')
    expect(add.closest('[data-dockkit-pane]')?.getAttribute('data-dockkit-pane')).toBe(right)
    fireEvent.click(add)
    expect(getPane(h.layout(), right).tabs.filter(id => h.layout().tabs[id]?.kind === 'guide')).toHaveLength(1)
    const closing = [...getPane(h.layout(), right).tabs]
    act(() => { for (const tabId of closing) h.actions.closeTab(SESSION, tabId) })
    expect(dockPaneIds(h.layout())).toHaveLength(1)
    expect(splitButtons()).toHaveLength(1)
    expect(splitButtons()[0]?.disabled).toBe(false)
  })
})

describe('intentsFor — the kit\'s gestures as one session\'s store actions', () => {
  it('binds every intent to the session, and asks the navigation face for a guide on add', () => {
    const actions = {
      focusTab: vi.fn(), focusPane: vi.fn(), splitPane: vi.fn(), closeTab: vi.fn(), duplicateTab: vi.fn(),
      floatTab: vi.fn(), unfloatPane: vi.fn(), placeTab: vi.fn(), dropTab: vi.fn(), moveFloat: vi.fn(),
      resizeFloat: vi.fn(), resizeSplit: vi.fn(),
    }
    const openTab = vi.fn()
    const intents = intentsFor(SESSION, actions as unknown as Parameters<typeof intentsFor>[1], openTab)
    const rect = { x: 1, y: 2, width: 300, height: 200 }
    const TAB_1 = 'tab-1' as TabId
    const PANE_1 = 'pane-1' as PaneId
    const PANE_2 = 'pane-2' as PaneId
    const SPLIT_1 = 'split-1' as SplitId
    intents.focusTab(TAB_1)
    intents.focusPane(PANE_1)
    intents.splitPane(PANE_1)
    intents.closeTab(TAB_1)
    intents.duplicateTab(TAB_1)
    intents.floatTab(TAB_1, rect)
    intents.unfloatPane(PANE_2)
    intents.placeTab(TAB_1, PANE_1, 0)
    intents.dropTab(TAB_1, PANE_1, 'right')
    intents.moveFloat(PANE_2, 30, 40)
    intents.resizeFloat(PANE_2, rect)
    intents.resizeSplit(SPLIT_1, [0.3, 0.7])
    expect(actions.focusTab).toHaveBeenCalledWith(SESSION, TAB_1)
    expect(actions.focusPane).toHaveBeenCalledWith(SESSION, PANE_1)
    expect(actions.splitPane).toHaveBeenCalledWith(SESSION, PANE_1)
    expect(actions.closeTab).toHaveBeenCalledWith(SESSION, TAB_1)
    expect(actions.duplicateTab).toHaveBeenCalledWith(SESSION, TAB_1)
    expect(actions.floatTab).toHaveBeenCalledWith(SESSION, TAB_1, rect)
    expect(actions.unfloatPane).toHaveBeenCalledWith(SESSION, PANE_2)
    expect(actions.placeTab).toHaveBeenCalledWith(SESSION, TAB_1, PANE_1, 0)
    expect(actions.dropTab).toHaveBeenCalledWith(SESSION, TAB_1, PANE_1, 'right')
    expect(actions.moveFloat).toHaveBeenCalledWith(SESSION, PANE_2, 30, 40)
    expect(actions.resizeFloat).toHaveBeenCalledWith(SESSION, PANE_2, rect)
    expect(actions.resizeSplit).toHaveBeenCalledWith(SESSION, SPLIT_1, [0.3, 0.7])
    // The add control is the guide opened by kind, in that pane, beside any guide elsewhere.
    intents.addTab(PANE_1)
    expect(openTab).toHaveBeenCalledWith('guide', { paneId: PANE_1, revealIfOpened: false })
  })
})

it('keeps a resource tab and reports a synchronous cleanup failure from its close button', async () => {
  const h = await mountSeat()
  const tab = h.open('terminal')
  const failure = new Error('process still running')
  const release = h.controller.registerCloseHandler('text', () => { throw failure })
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    fireEvent.click(element(h.view.container, `[data-dockkit-tab-close="${tab.id}"]`))
    await expect.poll(() => logged.mock.calls).toEqual([['Sidebar tab close failed:', failure]])
    expect(h.layout().tabs[tab.id]).toBeDefined()
    release()
    fireEvent.click(element(h.view.container, `[data-dockkit-tab-close="${tab.id}"]`))
    expect(h.layout().tabs[tab.id]).toBeUndefined()
  } finally {
    logged.mockRestore()
    release()
  }
})

describe('RightbarSeat on the mobile container', () => {
  it('drops the icon rail and fills the viewport without recording a manual mode', async () => {
    const h = await mountSeat(390, true, 1, true)
    h.open()
    expect(h.view.container.querySelector('[data-sidebar-right-rail]')).toBeNull()
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.dataset['sidebarRightPanel']).toBe('fullscreen')
    expect(panel.style.width).toBe('100%')
    expect(h.layout().mode).toBe('push')
    expect(h.frame.openRightbar).toHaveBeenLastCalledWith(false, true)
  })

  it('pushes an opened document full-screen and returns to the tree through the file back control', async () => {
    const h = await mountSeat(390, true, 1, true)
    // The compact seat starts closed; the explicit bar gesture opens the
    // seeded page that stands in for the tree the push drills out of.
    act(() => { h.controller.selectCompactKind('text') })
    expect(element(h.view.container, '[data-sidebar-right-body]')).toBeTruthy()
    h.open('a.txt')
    const editorTabId = h.instance.getSnapshot().bySession[SESSION]?.editorTabId
    expect(editorTabId).toBeDefined()
    const push = element(h.view.container, '[data-sidebar-right-file-push]')
    expect(push.querySelector('[data-sidebar-right-file-back]')).toBeTruthy()
    expect(element(h.view.container, '[data-sidebar-right-file-body] [data-tab-body]').dataset['tabBody']).toBe(editorTabId)
    expect(element(h.view.container, '[data-sidebar-right-body]').hasAttribute('data-sidebar-right-body-single')).toBe(true)
    fireEvent.click(element(h.view.container, '[data-sidebar-right-file-back]'))
    expect(h.instance.getSnapshot().bySession[SESSION]?.editorTabId).toBeUndefined()
    expect(h.view.container.querySelector('[data-sidebar-right-file-push]')).toBeNull()
    expect(element(h.view.container, '[data-sidebar-right-body]')).toBeTruthy()
    // The document tab itself stays open: reopening from the tree reveals it again.
    expect(h.layout().tabs[editorTabId!]).toBeDefined()
  })

  it.each([320, 390, 800])('keeps the compact fullscreen preview single at %ipx', async (width) => {
    const h = await mountSeat(width, true, 1, true)
    h.open('a.txt')
    const panel = element(h.view.container, '[data-sidebar-right-panel]')
    expect(panel.style.width).toBe('100%')
    expect(panel.dataset['sidebarRightPanel']).toBe('fullscreen')
    expect(element(h.view.container, '[data-sidebar-right-file-push]')).toBeTruthy()
    expect(element(h.view.container, '[data-sidebar-right-editor]').hasAttribute('data-sidebar-right-editor-single')).toBe(true)
    expect(h.frame.setRightbar).not.toHaveBeenCalled()
  })

  it('shows a compact fullscreen preview as a single pane, never a cramped split', async () => {
    // The compact frame passes mobile:true; its preview owns the panel and the
    // tree waits behind the back control, while the dock tab survives.
    const h = await mountSeat(420, true, 1, true)
    expect(h.view.container.querySelector('[data-sidebar-right-rail]')).toBeNull()
    h.open('a.txt')
    const editorTabId = h.instance.getSnapshot().bySession[SESSION]?.editorTabId
    expect(editorTabId).toBeDefined()
    expect(element(h.view.container, '[data-sidebar-right-file-body] [data-tab-body]').dataset['tabBody']).toBe(editorTabId)
    expect(element(h.view.container, '[data-sidebar-right-editor]').hasAttribute('data-sidebar-right-editor-single')).toBe(true)
    expect(element(h.view.container, '[data-sidebar-right-body]').hasAttribute('data-sidebar-right-body-single')).toBe(true)
    const files = Object.values(h.layout().tabs).find(tab => tab.kind === 'files')!
    expect(getPane(h.layout(), h.layout().activePaneId).activeTabId).toBe(files.id)
  })

  it('keeps the merged tree and pane on a desktop seat', async () => {
    const h = await mountSeat(1440, true, 1)
    expect(h.view.container.querySelector('[data-sidebar-right-rail]')).not.toBeNull()
    h.open('a.txt')
    const editorTabId = h.instance.getSnapshot().bySession[SESSION]?.editorTabId
    expect(editorTabId).toBeDefined()
    expect(h.view.container.querySelector('[data-sidebar-right-file-push]')).toBeNull()
    expect(h.view.container.querySelector(`[data-sidebar-right-editor] [data-tab-body="${editorTabId}"]`)).not.toBeNull()
  })
})

describe('resolveRailOpen', () => {
  it('prefers explicit intent, then the restored surface, then the shipped open default', () => {
    expect(resolveRailOpen(true, false)).toBe(true)
    expect(resolveRailOpen(false, true)).toBe(false)
    expect(resolveRailOpen(null, true)).toBe(true)
    expect(resolveRailOpen(null, false)).toBe(false)
    expect(resolveRailOpen(null, undefined)).toBe(true)
  })
})

describe('compact presentation storage', () => {
  it('never persists the compact open flag or rewrites the desktop surface', () => {
    const first = new SidebarRightRail()
    first.setKindOnly('files')
    first.setCompactOpen(true)
    expect(first.compactOpen.getSnapshot()).toBe(true)
    const second = new SidebarRightRail()
    expect(second.compactOpen.getSnapshot()).toBe(false)
    expect(second.state.getSnapshot().open).toBeNull()
    expect(second.state.getSnapshot().kind).toBe('files')
  })
})

describe('SeatLeaveReports', () => {
  it('runs both reports when two seats unmount in one commit', async () => {
    const reports = new SeatLeaveReports()
    const firstSeat = Symbol('first')
    const secondSeat = Symbol('second')
    const first = vi.fn()
    const second = vi.fn()
    reports.enter(firstSeat)
    reports.enter(secondSeat)
    reports.leave(firstSeat, first)
    reports.leave(secondSeat, second)
    await Promise.resolve()
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
  })

  it('keeps only the latest report for one seat token', async () => {
    const reports = new SeatLeaveReports()
    const seat = Symbol('seat')
    const first = vi.fn()
    const second = vi.fn()
    reports.enter(seat)
    reports.leave(seat, first)
    reports.leave(seat, second)
    await Promise.resolve()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
  })

  it('drops a departing report when a replacement seat mounts in the same commit', async () => {
    const reports = new SeatLeaveReports()
    const departing = Symbol('departing')
    const replacement = Symbol('replacement')
    const close = vi.fn()
    reports.enter(departing)
    reports.leave(departing, close)
    reports.enter(replacement)
    await Promise.resolve()
    expect(close).not.toHaveBeenCalled()
  })
})

describe('the reveal glow', () => {
  it('marks the pane of a revealed tab already on screen, docked or floating, restarts on a repeat, and clears when the animation ends', async () => {
    const h = await mountSeat()
    const a = h.open('a.txt', { destination: 'sidebar' })
    h.open('b.txt', { destination: 'sidebar' })
    const marked = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-sidebar-right-flash]')]
    expect(marked()).toEqual([])
    // Switching back to a background tab is the visible change and marks nothing.
    h.open('a.txt', { destination: 'sidebar' })
    expect(marked()).toEqual([])
    h.open('a.txt', { destination: 'sidebar' })
    const pane = document.querySelector<HTMLElement>(`[data-dockkit-pane="${h.layout().activePaneId}"]`)!
    expect(marked()).toEqual([pane])
    expect(pane.dataset.sidebarRightFlash).toBe('odd')
    h.open('a.txt', { destination: 'sidebar' })
    expect(pane.dataset.sidebarRightFlash).toBe('even')
    fireEvent.animationEnd(pane)
    expect(marked()).toEqual([])
    act(() => { h.controller.float(a.id) })
    // Enpoi: a plain open lands in the editor pane; naming the float host is
    // the gesture that reveals the floating copy and marks its panel.
    h.open('a.txt', { destination: 'float' })
    const floating = document.querySelector<HTMLElement>('[data-dockkit-float]')!
    expect(marked()).toEqual([floating])
    fireEvent.animationEnd(floating)
    // An open that lands new content marks nothing.
    h.open('c.txt', { destination: 'sidebar' })
    expect(marked()).toEqual([])
  })

  it('plays each request once and only on screen: a hidden Session ends its glow and never replays it, and a later mount skips it', async () => {
    const h = await mountSeat()
    h.open('a.txt', { destination: 'sidebar' })
    h.open('b.txt', { destination: 'sidebar' })
    const marked = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-sidebar-right-flash]')]
    h.open('b.txt', { destination: 'sidebar' })
    expect(marked()).toHaveLength(1)
    act(() => { h.runtime.panelInfo.set({ activePanelId: 'other-panel' as MainPanelId }) })
    expect(marked()).toEqual([])
    act(() => { h.runtime.panelInfo.set({ activePanelId: null }) })
    expect(marked()).toEqual([])
    // A request whose Session is hidden in the same commit is dropped, not deferred.
    act(() => {
      h.controller.openResource('dsh-resource://file/session/s-test/b.txt', { destination: 'sidebar' })
      h.runtime.panelInfo.set({ activePanelId: 'other-panel' as MainPanelId })
    })
    expect(marked()).toEqual([])
    act(() => { h.runtime.panelInfo.set({ activePanelId: null }) })
    expect(marked()).toEqual([])
    // A second panel for the Session mounts after the request and leaves it unplayed.
    const again = h.runtime.renderSlot('rightbar', { width: 420, viewportWidth: 1440, canShow: true, mobile: false })
    expect(again.container.querySelector('[data-dockkit-pane]')).not.toBeNull()
    expect(marked()).toEqual([])
    // A new request still plays.
    h.open('b.txt', { destination: 'sidebar' })
    expect(marked().length).toBeGreaterThan(0)
  })
})
