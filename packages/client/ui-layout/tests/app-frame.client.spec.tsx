// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
/** Frame interactions with a real store and explicitly driven browser measurements. */
import type { GlobalStandardProps, RenderOpts } from '@deepseek-ai/dsh-client-ui-slots'
import { allowAllAccess, bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { AppFrame } from '../src/client/AppFrame.tsx'
import type { AppFrameProps } from '../src/client/AppFrame.tsx'
import type { MainPanelId, RightbarOwnerProps, SidebarOwnerProps } from '../src/client/index.ts'
import { createLayoutStore } from '../src/client/stores.ts'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { getLayoutModeRuntime } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DeviceSnapshot } from '@deepseek-ai/dsh-client-ui-primitives'

const desktopDevice: DeviceSnapshot = {
  device: 'desktop', pointer: 'fine', width: 1920, restingHeight: 900, keyboardOpen: false, keyboardInset: 0,
}

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']
let selectedSession: SessionId | undefined
let selectedSessionTitle: string | undefined
let workspacesReady = true
type AttentionSnapshot = Parameters<Parameters<AppFrameProps['useSessionStatus']>[0]>[0]
const noAttention: AttentionSnapshot = new Map()
const useSessionStatus: AppFrameProps['useSessionStatus'] = selector => selector(noAttention)

let observers: ResizeObserverStub[]
class ResizeObserverStub {
  disconnected = false
  constructor(private callback: ResizeObserverCallback) { observers.push(this) }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void { this.disconnected = true }
  fire(): void { this.callback([], this) }
}

let frameWidth: number
let animationFrames: Map<number, FrameRequestCallback>
let nextFrame: number
let originalTitle: string
let foldedLandscape: SnapshotStore<boolean>
const restoreProperties: (() => void)[] = []

function replaceProperty<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  restoreProperties.push(() => {
    if (descriptor === undefined) Reflect.deleteProperty(target, key)
    else Object.defineProperty(target, key, descriptor)
  })
  Object.defineProperty(target, key, { configurable: true, writable: true, value })
}

/** Flush one browser frame without depending on the worker's timer cadence. */
function flushFrames(): void {
  for (const [id, callback] of [...animationFrames]) {
    if (!animationFrames.delete(id)) continue
    callback(0)
  }
}

function resize(width: number): void {
  frameWidth = width
  act(() => {
    for (const observer of observers) if (!observer.disconnected) observer.fire()
    flushFrames()
  })
}

function mountFrame(windowWidth = frameWidth, sidebarWidth = 280, content?: AppFrameProps['renderSlot']) {
  vi.stubGlobal('innerWidth', windowWidth)
  const instance = createLayoutStore().create()
  if (sidebarWidth !== 0) instance.actions.setSidebar(sidebarWidth)
  const slotCalls: { key: string; props: object; options: RenderOpts | undefined }[] = []
  const renderSlot: AppFrameProps['renderSlot'] = (key, owner, options) => {
    slotCalls.push({ key, props: owner, options })
    // The settings surface is a body portal and renders no frame child while
    // closed; keep the synthetic frame grid geometry unchanged.
    if (key === 'settings.surface') return null
    return content?.(key, owner, options) ?? <div data-testid={`${key}-content`} data-entry-key={options?.entryKey} />
  }
  const useSessions: AppFrameProps['useSessions'] = sel => sel({
    ids: selectedSession === undefined ? [] : [selectedSession],
    byId: selectedSession === undefined ? {} : {
      [selectedSession]: {
        id: selectedSession, displayTitle: 'Test', running: false, retainedBy: { mainView: 1 }, blank: false, updatedAt: 1,
        ...(selectedSessionTitle === undefined ? {} : { title: selectedSessionTitle }),
      },
    },
    phase: 'ready',
    projectionsBySession: {},
  })
  const workspaceState: WorkspaceSnapshot = {
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    ...(workspacesReady ? {} : { state: 'loading' as const, phase: 'pending' as const }),
  }
  const useStore = bindSnapshotSelector(instance)
  const usePanelInfo = bindSnapshotSelector({
    getSnapshot: () => instance.getSnapshot().panelInfo,
    subscribe: listener => instance.subscribe(listener),
  })
  const element = () => (
    <AppFrame
      useStore={useStore}
      actions={instance.actions}
      renderSlot={renderSlot}
      useSessions={useSessions}
      usePanelInfo={usePanelInfo}
      useFoldedLandscape={bindSnapshotSelector(foldedLandscape)}
      useSessionStatus={useSessionStatus}
      useSessionRetainInfo={() => undefined}
      useContextMenu={contextMenuHook()} useResource={useResource}
      useWorkspaces={sel => sel(workspaceState)}
      useDevice={selector => selector(desktopDevice)}
      dismissBack={() => false}
      subscribeAsks={() => undefined}
      {...allowAllAccess}
      t={key => key === 'brand.localBuild' ? 'DSH Local Build' : key}
    />
  )
  const utils = render(element())
  const frame = utils.container.firstElementChild as HTMLElement
  return {
    ...utils, instance, frame, slotCalls,
    rerenderFrame: () => { utils.rerender(element()) },
    rightOwner: () => slotCalls.findLast(c => c.key === 'rightbar')!.props as RightbarOwnerProps,
    sidebarOwner: () => slotCalls.findLast(c => c.key === 'sidebar')!.props as SidebarOwnerProps,
  }
}

/** Target track widths: the registered variables are what the frame animates. */
function tracks(frame: HTMLElement): number[] {
  const sidebar = Number.parseFloat(frame.style.getPropertyValue('--dsh-sidebar-track'))
  const width = Number.parseFloat(frame.style.getPropertyValue('--dsh-rightbar-width'))
  const progress = Number.parseFloat(frame.style.getPropertyValue('--dsh-rightbar-progress')) || 0
  if (Number.isNaN(sidebar) || Number.isNaN(width)) throw new Error(`unexpected tracks: ${frame.style.cssText}`)
  return [sidebar, width * progress]
}

function handleFor(frame: HTMLElement, side: 'sidebar' | 'rightbar'): HTMLElement {
  const handle = frame.querySelector<HTMLElement>(`[data-side="${side}"]`)
  if (handle === null) throw new Error(`missing ${side} resize handle`)
  return handle
}

function pointer(handle: Element, type: string, clientX: number, pointerId = 1, button = 0): void {
  act(() => { handle.dispatchEvent(new PointerEvent(type, { pointerId, clientX, button, bubbles: true })) })
}

function drag(handle: Element, fromX: number, toX: number): void {
  pointer(handle, 'pointerdown', fromX)
  pointer(handle, 'pointermove', toX)
  act(flushFrames)
  pointer(handle, 'pointerup', toX)
}

beforeEach(() => {
  originalTitle = document.title
  localStorage.clear()
  frameWidth = 1920
  selectedSession = 's-test' as SessionId
  selectedSessionTitle = undefined
  workspacesReady = true
  observers = []
  animationFrames = new Map()
  nextFrame = 1
  vi.stubEnv('DSH_CLIENT_TITLE', undefined)
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  foldedLandscape = createSnapshotStore(false)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrame++
    animationFrames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { animationFrames.delete(id) })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    width: frameWidth, height: 1080, top: 0, left: 0, right: frameWidth, bottom: 1080,
    x: 0, y: 0, toJSON: () => ({}),
  }))
  // jsdom has no pointer capture. Each element retains the actual pointer id,
  // and teardown restores absent methods as well as existing descriptors.
  const captured = new WeakMap<Element, number>()
  replaceProperty(Element.prototype, 'setPointerCapture', function (this: Element, id: number) { captured.set(this, id) })
  replaceProperty(Element.prototype, 'releasePointerCapture', function (this: Element) { captured.delete(this) })
  replaceProperty(Element.prototype, 'hasPointerCapture', function (this: Element, id: number) { return captured.get(this) === id })
})

afterEach(() => {
  try {
    cleanup()
    // The provider is browser-wide; settle it on desktop after the frame
    // releases it so a compact reading cannot leak into the next case.
    getLayoutModeRuntime().setFrameWidth(1920)
  } finally {
    delete document.documentElement.dataset.platform
    for (const restore of restoreProperties.splice(0).reverse()) restore()
    document.title = originalTitle
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})

describe('AppFrame', () => {
  it('localizes the product title without a configured build title', () => {
    mountFrame()
    expect(document.title).toBe('DSH Local Build')
  })

  it('follows the selected durable Session title', () => {
    vi.stubEnv('DSH_CLIENT_TITLE', 'Product')
    selectedSessionTitle = 'First'
    const { rerenderFrame } = mountFrame()
    expect(document.title).toBe('First — Product')
    selectedSessionTitle = 'Revised'
    rerenderFrame()
    expect(document.title).toBe('Revised — Product')
    selectedSession = undefined
    rerenderFrame()
    expect(document.title).toBe('Product')
  })

  it('renders owner props for the fresh-install default closed sidebar and prospective right panel', () => {
    const { frame, rightOwner, sidebarOwner, slotCalls } = mountFrame(frameWidth, 0)
    expect(tracks(frame)).toEqual([56, 0])
    expect(sidebarOwner()).toEqual({ collapsed: true, width: 56, drawer: false })
    expect(rightOwner()).toEqual({ width: 420, viewportWidth: 1920, canShow: true, mobile: false })
    expect(slotCalls.find(c => c.key === 'main')).toEqual({ key: 'main', props: {}, options: { entryKey: 'conversation' } })
  })

  it('renders owner props for the expanded sidebar and prospective right panel', () => {
    const { frame, rightOwner, sidebarOwner, slotCalls } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0])
    expect(sidebarOwner()).toEqual({ collapsed: false, width: 280, drawer: false })
    expect(rightOwner()).toEqual({ width: 420, viewportWidth: 1920, canShow: true, mobile: false })
    expect(slotCalls.find(c => c.key === 'main')).toEqual({ key: 'main', props: {}, options: { entryKey: 'conversation' } })
  })

  it('renders the column and bottom outlets without a current Session', () => {
    selectedSession = undefined
    const { frame, getByTestId } = mountFrame()
    expect(getByTestId('main-content').getAttribute('data-entry-key')).toBe('conversation')
    expect(getByTestId('sidebar-content')).toBeTruthy()
    expect(getByTestId('rightbar-content')).toBeTruthy()
    expect(getByTestId('shell.bottom-content').parentElement?.hasAttribute('data-shell-bottom')).toBe(true)
    expect(tracks(frame)).toEqual([280, 0])
  })

  it('renders both occupants before workspace baselines settle', () => {
    workspacesReady = false
    const { getByTestId } = mountFrame()
    expect(getByTestId('main-content').getAttribute('data-entry-key')).toBe('conversation')
    expect(getByTestId('rightbar-content')).toBeTruthy()
  })

  it('keeps Windows caption controls mounted with a zero-width collapsed column', () => {
    document.documentElement.setAttribute('data-windows-titlebar', '')
    try {
      const { frame, instance, sidebarOwner, getByTestId, queryByTestId } = mountFrame()
      act(() => { instance.actions.toggleSidebar() })
      expect(tracks(frame)[0]).toBe(0)
      expect(sidebarOwner()).toMatchObject({ collapsed: true, width: 0, drawer: false })
      expect(getByTestId('sidebar-content')).toBeTruthy()
      expect(getByTestId('sidebar-content').closest('[inert]')).toBeNull()
      // The caption row keeps the reopen controls; the darwin-only
      // shell.leading seat must not mount a duplicate set.
      expect(queryByTestId('shell.leading-content')).toBeNull()
    } finally {
      document.documentElement.removeAttribute('data-windows-titlebar')
    }
  })

  it('keeps the closed sidebar mounted at its 56px rail without a handle', () => {
    const { frame, instance, sidebarOwner, getByTestId, queryByTestId } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([56, 0])
    expect(sidebarOwner()).toEqual({ collapsed: true, width: 56, drawer: false })
    expect(getByTestId('sidebar-content')).toBeTruthy()
    expect(frame.querySelector('[data-side="sidebar"]')).toBeNull()
    // The rail keeps the window chrome housed: no shell.leading seat.
    expect(queryByTestId('shell.leading-content')).toBeNull()
    expect(frame.querySelector('[data-shell-leading-band]')).toBeNull()
  })

  it('mounts the shell.leading seat only while the darwin collapse hides the column', () => {
    document.documentElement.dataset.platform = 'darwin'
    const { frame, instance, sidebarOwner, queryByTestId } = mountFrame()
    // The frame declares no window drag of its own: every chrome row owns its
    // run (ui-sidebar, ui-dockkit, ui-conversation, ui-plugin-manager).
    expect(frame.querySelector('[data-shell-leading-band]')).toBeNull()
    expect(queryByTestId('shell.leading-content')).toBeNull()
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)).toEqual([0, 0])
    expect(sidebarOwner()).toEqual({ collapsed: true, width: 0, drawer: false })
    expect(frame.querySelector('[data-shell-leading]')).not.toBeNull()
    expect(queryByTestId('shell.leading-content')).toBeTruthy()
    act(() => { instance.actions.toggleSidebar() })
    expect(queryByTestId('shell.leading-content')).toBeNull()
  })

  it('switches only the keyed main outlet when the active panel changes', () => {
    selectedSessionTitle = 'Session title'
    const { instance, frame, slotCalls, getByTestId, queryByTestId } = mountFrame()
    const sessionId = selectedSession
    const layoutInfo = instance.getSnapshot().layoutInfo
    for (const panelId of ['panel-a' as MainPanelId, 'panel-b' as MainPanelId, null]) {
      slotCalls.length = 0
      act(() => { instance.actions.selectPanel(panelId) })
      // A global panel owns the whole centre: the Session-only rightbar seat
      // is not drawn at all. Returning to the Conversation restores it.
      const expectedKeys = panelId === null ? ['rightbar', 'main'] : ['main']
      expect(slotCalls.map(call => call.key)).toEqual(expectedKeys)
      const mainCall = slotCalls.find(call => call.key === 'main')
      expect(mainCall).toEqual({ key: 'main', props: {}, options: { entryKey: panelId ?? 'conversation' } })
      if (panelId === null) expect(queryByTestId('rightbar-content')).toBeTruthy()
      else expect(queryByTestId('rightbar-content')).toBeNull()
      expect(getByTestId('main-content').getAttribute('data-entry-key')).toBe(panelId ?? 'conversation')
      expect(instance.getSnapshot().panelInfo).toEqual({ activePanelId: panelId })
      expect(instance.getSnapshot().layoutInfo).toBe(layoutInfo)
      expect(tracks(frame)).toEqual([280, 0])
      expect(selectedSession).toBe(sessionId)
      expect(document.title).toBe(panelId === null ? 'Session title — DSH Local Build' : 'DSH Local Build')
    }
  })
})

describe('AppFrame normal width concessions', () => {
  it('centers the sidebar while folded in landscape and restores its width without remounting', () => {
    frameWidth = 951
    const { frame, instance, sidebarOwner, getByTestId, unmount } = mountFrame()
    act(() => { instance.actions.setSidebar(360); instance.actions.toggleSidebar() })
    const sidebar = getByTestId('sidebar-content')
    expect(tracks(frame)[0]).toBe(360)
    fireEvent.transitionEnd(frame, { propertyName: 'grid-template-columns' })
    act(() => { foldedLandscape.set(true) })
    expect(tracks(frame)).toEqual([475.5, 0])
    expect(frame.dataset.animating).toBe('true')
    expect(sidebarOwner()).toEqual({ collapsed: false, width: 475.5, drawer: false })
    expect(frame.querySelector('[data-side="sidebar"]')).toBeNull()
    expect(getByTestId('sidebar-content')).toBe(sidebar)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)[0]).toBe(56)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)[0]).toBe(475.5)
    fireEvent.transitionEnd(frame, { propertyName: 'grid-template-columns' })
    act(() => { foldedLandscape.set(false) })
    expect(tracks(frame)[0]).toBe(360)
    expect(frame.dataset.animating).toBe('true')
    expect(frame.querySelector('[data-side="sidebar"]')).not.toBeNull()
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(360)
    unmount()
  })

  it('measures the frame, not the window, before drawing the slim first-open default', () => {
    frameWidth = 1000
    const { instance, rightOwner } = mountFrame(1920)
    expect(instance.getSnapshot().layoutInfo.viewportWidth).toBe(1000)
    expect(rightOwner()).toEqual({ width: 376, viewportWidth: 1000, canShow: true, mobile: false })
    act(() => { instance.actions.openRightbar(true, false) })
    // Opening records nothing: the shipped default keeps following the frame.
    expect(instance.getSnapshot().layoutInfo.rightbar).toBeNull()
    resize(1920)
    expect(rightOwner().width).toBe(420)
  })

  it('shrinks the right panel to 300px, drops its track, and only then squeezes center', () => {
    const { frame, instance, rightOwner } = mountFrame()
    act(() => { instance.actions.setSidebar(420); instance.actions.openRightbar(true, false) })
    resize(1200)
    expect(tracks(frame)).toEqual([420, 376])
    expect(rightOwner()).toEqual({ width: 376, viewportWidth: 1200, canShow: true, mobile: false })
    resize(1120)
    expect(tracks(frame)).toEqual([420, 300])
    resize(1119)
    expect(tracks(frame)).toEqual([420, 0])
    expect(rightOwner()).toEqual({ width: 0, viewportWidth: 1119, canShow: false, mobile: false })
    expect(frame.querySelector('[data-side="rightbar"]')).toBeNull()
    expect(instance.getSnapshot().layoutInfo).toMatchObject({ rightbarShown: true, rightbar: null })
    act(() => { instance.actions.closeRightbar() })
    resize(950)
    expect(tracks(frame)).toEqual([56, 0])
    resize(1920)
    expect(tracks(frame)).toEqual([420, 0])
  })

  it('uses the compact chrome below 900px instead of squeezing desktop columns', () => {
    frameWidth = 800
    const { frame, rightOwner, queryByTestId } = mountFrame()
    expect(document.documentElement.dataset.layout).toBe('compact')
    expect(frame.hasAttribute('data-mobile-frame')).toBe(true)
    expect(frame.querySelector('[data-mobile-bar]')).toBeTruthy()
    expect(frame.querySelector('[data-mobile-content]')).toBeTruthy()
    expect(frame.querySelector('[data-side="sidebar"]')).toBeNull()
    expect(queryByTestId('sidebar-content')).toBeNull()
    expect(rightOwner()).toEqual({ width: 800, viewportWidth: 800, canShow: true, mobile: true })
  })

  it('keeps the main and rightbar DOM identity across a live layout-mode switch', () => {
    const { frame, getByTestId, rightOwner } = mountFrame()
    const main = getByTestId('main-content')
    const rightbar = getByTestId('rightbar-content')
    expect(document.documentElement.dataset.layout).toBe('desktop')
    resize(800)
    expect(document.documentElement.dataset.layout).toBe('compact')
    expect(frame.hasAttribute('data-mobile-frame')).toBe(true)
    expect(getByTestId('main-content')).toBe(main)
    expect(getByTestId('rightbar-content')).toBe(rightbar)
    expect(rightOwner().mobile).toBe(true)
    resize(1920)
    expect(document.documentElement.dataset.layout).toBe('desktop')
    expect(getByTestId('main-content')).toBe(main)
    expect(getByTestId('rightbar-content')).toBe(rightbar)
    expect(rightOwner().mobile).toBe(false)
  })

  it.each([[899, 'compact'], [900, 'desktop']])('reports %s as %s', (width, mode) => {
    frameWidth = width
    const { frame, rightOwner } = mountFrame()
    expect(document.documentElement.dataset.layout).toBe(mode)
    expect(frame.hasAttribute('data-mobile-frame')).toBe(mode === 'compact')
    expect(rightOwner().mobile).toBe(mode === 'compact')
  })

  it('auto-collapses only below 1024px and preserves the wide sidebar preference', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.setSidebar(400) })
    resize(1024)
    expect(tracks(frame)[0]).toBe(400)
    resize(1023)
    expect(tracks(frame)[0]).toBe(56)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)[0]).toBe(400)
    resize(980)
    expect(tracks(frame)[0]).toBe(400)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)[0]).toBe(56)
    resize(1920)
    expect(tracks(frame)[0]).toBe(400)
  })

  it('re-expands a wide-closed sidebar at the default width while narrow', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.toggleSidebar() })
    resize(980)
    act(() => { instance.actions.toggleSidebar() })
    expect(tracks(frame)[0]).toBe(280)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(0)
  })
})

describe('AppFrame right panel presentation', () => {
  it('releases the fullscreen track with the instant marker while clearing fullscreen', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, true) })
    expect(tracks(frame)).toEqual([280, 420])
    act(() => { instance.actions.closeRightbar() })
    expect(tracks(frame)).toEqual([280, 0])
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
    expect(frame.dataset.rightbarInstant).toBe('true')
    expect(frame.querySelector('[data-side="rightbar"]')).toBeNull()
    act(() => { instance.actions.closeRightbar() })
    expect(frame.dataset.rightbarInstant).toBe('true')
  })

  it('marks restoration instant without suppressing the following normal close', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, true) })
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([280, 420])
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
    expect(frame.dataset.rightbarInstant).toBe('true')
    act(() => { instance.actions.closeRightbar() })
    expect(tracks(frame)).toEqual([280, 0])
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
    expect(frame.dataset.rightbarInstant).toBeUndefined()
  })

  it.each(['setSidebar', 'toggleSidebar', 'setRightbar', 'viewport', 'open'] as const)('reenables normal transitions after %s', (action) => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, true); instance.actions.closeRightbar() })
    expect(frame.dataset.rightbarInstant).toBe('true')
    act(() => {
      if (action === 'viewport') resize(1800)
      else if (action === 'open') instance.actions.openRightbar(true, false)
      else if (action === 'toggleSidebar') instance.actions.toggleSidebar()
      else instance.actions[action](350)
    })
    expect(frame.dataset.rightbarInstant).toBeUndefined()
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
  })

  it('keeps fullscreen suppression independent from resetting the instant marker', () => {
    const { frame, instance } = mountFrame()
    act(() => { instance.actions.openRightbar(true, true) })
    act(() => { instance.actions.setSidebar(350) })
    expect(frame.dataset.rightbarInstant).toBeUndefined()
    expect(frame.dataset.rightbarFullscreen).toBe('true')
  })

  it('preserves normal tracks through fullscreen and hides the outer resize handle', () => {
    const { frame, instance, rightOwner } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([280, 420])
    expect(handleFor(frame, 'rightbar').style.left).toBe('1500px')
    act(() => { instance.actions.openRightbar(true, true) })
    expect(tracks(frame)).toEqual([280, 420])
    expect(rightOwner().width).toBe(420)
    expect(frame.dataset.rightbarFullscreen).toBe('true')
    expect(frame.querySelector('[data-side="rightbar"]')).toBeNull()
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([280, 420])
    expect(handleFor(frame, 'rightbar').style.left).toBe('1500px')
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
    act(() => { instance.actions.closeRightbar() })
    expect(tracks(frame)).toEqual([280, 0])
    expect(frame.querySelector('[data-side="rightbar"]')).toBeNull()
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
  })

  it('inserts a fullscreen track and its transition-suppression marker in the same render', () => {
    const { frame, instance } = mountFrame()
    expect(tracks(frame)).toEqual([280, 0])
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
    act(() => { instance.actions.openRightbar(true, true) })
    expect(tracks(frame)).toEqual([280, 420])
    expect(frame.dataset.rightbarFullscreen).toBe('true')
    expect(frame.querySelector('[data-side="rightbar"]')).toBeNull()
    act(() => { instance.actions.openRightbar(true, false) })
    expect(tracks(frame)).toEqual([280, 420])
    expect(frame.dataset.rightbarFullscreen).toBeUndefined()
  })

  it('keeps the compact right panel fullscreen without a desktop track', () => {
    frameWidth = 800
    const { frame, instance, rightOwner } = mountFrame()
    act(() => { instance.actions.openRightbar(false, true) })
    expect(document.documentElement.dataset.layout).toBe('compact')
    expect(rightOwner()).toEqual({ width: 800, viewportWidth: 800, canShow: true, mobile: true })
    expect(instance.getSnapshot().layoutInfo.rightbarShown).toBe(true)
    expect(frame.querySelector('[data-side="rightbar"]')).toBeNull()
  })

  it('keeps resolved panel width independent of the requested track', () => {
    const { frame, instance, rightOwner } = mountFrame()
    act(() => { instance.actions.openRightbar(false, false) })
    resize(1100)
    expect(tracks(frame)).toEqual([280, 0])
    expect(rightOwner().width).toBe(376)
    drag(handleFor(frame, 'rightbar'), 680, 690)
    expect(instance.getSnapshot().layoutInfo.rightbar).toEqual({ px: 366, ratio: 366 / 1100 })
    expect(rightOwner().width).toBe(366)
    expect(tracks(frame)[1]).toBe(0)
  })
})

describe('AppFrame track easing', () => {
  it('eases tracks only across a discrete toggle, never for viewport updates', () => {
    const { frame, instance } = mountFrame()
    expect(frame.dataset.animating).toBeUndefined()
    // Window-driven track updates follow the frame edge instantly.
    resize(1600)
    expect(frame.dataset.animating).toBeUndefined()
    vi.useFakeTimers()
    try {
      act(() => { instance.actions.toggleSidebar() })
      expect(frame.dataset.animating).toBe('true')
      // Foreign transition ends (e.g. the handle's left) do not settle it...
      act(() => {
        frame.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'left' }))
      })
      act(() => { vi.advanceTimersByTime(400) })
      expect(frame.dataset.animating).toBe('true')
      // ...the track transition's own end does, after the settle grace that
      // also keeps a spam retarget from clearing the marker mid-ride.
      act(() => {
        frame.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'grid-template-columns' }))
      })
      act(() => { vi.advanceTimersByTime(249) })
      expect(frame.dataset.animating).toBe('true')
      act(() => { vi.advanceTimersByTime(1) })
      expect(frame.dataset.animating).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lands the responsive auto-collapse instantly, keeping user toggles eased', () => {
    const { frame, instance } = mountFrame()
    // Shrinking across the breakpoint flips the collapse in the same update as
    // the viewport change: no easing, the tracks land with the window edge.
    resize(900)
    expect(frame.dataset.sidebarCollapsed).toBe('true')
    expect(frame.dataset.animating).toBeUndefined()
    // A user toggle at the now-stable viewport still eases.
    act(() => { instance.actions.toggleSidebar() })
    expect(frame.dataset.animating).toBe('true')
  })

  it('animates the rightbar track flip and settles by timeout without a transition end', () => {
    vi.useFakeTimers()
    try {
      const { frame, instance } = mountFrame()
      act(() => { instance.actions.openRightbar(true, false) })
      expect(frame.dataset.animating).toBe('true')
      // Covered or reduced-motion frames fire no transitionend; the backstop
      // schedules the reset and the settle grace elapses before it lands.
      act(() => { vi.advanceTimersByTime(600) })
      expect(frame.dataset.animating).toBe('true')
      act(() => { vi.advanceTimersByTime(250) })
      expect(frame.dataset.animating).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the marker while a retargeted track transition is still running', () => {
    vi.useFakeTimers()
    try {
      const { frame, instance } = mountFrame()
      act(() => { instance.actions.toggleSidebar() })
      expect(frame.dataset.animating).toBe('true')
      // The end event of a replaced transition dispatches into the fresh
      // listener; the retargeted one is still gliding when the grace elapses,
      // so the settle re-arms instead of clearing the marker.
      const running: { playState: string; transitionProperty: string }[] = [
        { playState: 'running', transitionProperty: '--dsh-sidebar-track' },
      ]
      replaceProperty(
        frame,
        'getAnimations',
        (() => running) as unknown as HTMLElement['getAnimations'],
      )
      act(() => {
        frame.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'grid-template-columns' }))
      })
      act(() => { vi.advanceTimersByTime(500) })
      expect(frame.dataset.animating).toBe('true')
      running.length = 0
      act(() => { vi.advanceTimersByTime(250) })
      expect(frame.dataset.animating).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a pending settle when a newer toggle starts its ride', () => {
    vi.useFakeTimers()
    try {
      const { frame, instance } = mountFrame()
      act(() => { instance.actions.toggleSidebar() })
      act(() => {
        frame.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'grid-template-columns' }))
      })
      // The next spam toggle re-runs the effect before the grace elapses: its
      // cleanup cancels the pending settle, so the marker survives the burst.
      act(() => { instance.actions.toggleSidebar() })
      act(() => { vi.advanceTimersByTime(400) })
      expect(frame.dataset.animating).toBe('true')
      act(() => {
        frame.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName: 'grid-template-columns' }))
      })
      act(() => { vi.advanceTimersByTime(250) })
      expect(frame.dataset.animating).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a settle whose toggle generation was superseded', () => {
    vi.useFakeTimers()
    try {
      const { frame, instance } = mountFrame()
      const listeners: EventListener[] = []
      const original = frame.addEventListener.bind(frame)
      replaceProperty(frame, 'addEventListener', ((type: string, listener: EventListener) => {
        if (type === 'transitionend') listeners.push(listener)
        original(type, listener)
      }) as HTMLElement['addEventListener'])
      act(() => { instance.actions.toggleSidebar() })
      act(() => { instance.actions.toggleSidebar() })
      expect(frame.dataset.animating).toBe('true')
      replaceProperty(frame, 'getAnimations', () => [])
      const endEvent = () => {
        const event = Object.assign(new Event('transitionend'), { propertyName: 'grid-template-columns' })
        Object.defineProperty(event, 'target', { value: frame })
        return event
      }
      // The first generation's listener fires in the same tick as the second
      // toggle's commit, before its cleanup could cancel the timer; its stale
      // generation must keep the fresh marker up.
      act(() => { listeners[0]!(endEvent()) })
      act(() => { vi.advanceTimersByTime(250) })
      expect(frame.dataset.animating).toBe('true')
      act(() => { listeners[1]!(endEvent()) })
      act(() => { vi.advanceTimersByTime(250) })
      expect(frame.dataset.animating).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AppFrame pointer resizing', () => {
  it('updates columns during the gesture and freezes the drag-start width', () => {
    const { frame, instance } = mountFrame()
    const handle = handleFor(frame, 'sidebar')
    pointer(handle, 'pointerdown', 280)
    expect(frame.dataset.dragging).toBe('true')
    pointer(handle, 'pointermove', 320)
    pointer(handle, 'pointermove', 340)
    expect(animationFrames.size).toBe(1)
    act(flushFrames)
    expect(tracks(frame)[0]).toBe(340)
    pointer(handle, 'pointermove', 360)
    act(flushFrames)
    expect(tracks(frame)[0]).toBe(360)
    pointer(handle, 'pointerup', 360)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(360)
    expect(frame.dataset.dragging).toBeUndefined()
    expect(handle.hasPointerCapture(1)).toBe(false)
  })

  it('starts a conceded right drag at its actual width, shared by panel and track', () => {
    const { frame, instance, rightOwner } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    resize(1100)
    const handle = handleFor(frame, 'rightbar')
    expect(rightOwner().width).toBe(376)
    expect(tracks(frame)[1]).toBe(376)
    expect(handle.style.left).toBe('724px')
    drag(handle, 680, 690)
    expect(instance.getSnapshot().layoutInfo.rightbar).toEqual({ px: 366, ratio: 366 / 1100 })
    expect(rightOwner().width).toBe(366)
    expect(tracks(frame)[1]).toBe(366)
    expect(handle.style.left).toBe('734px')
  })

  it('widens to the 70% limit and shrinks to 300px through pointer input', () => {
    frameWidth = 3000
    const { frame, instance, rightOwner } = mountFrame()
    act(() => { instance.actions.toggleSidebar(); instance.actions.openRightbar(true, false) })
    drag(handleFor(frame, 'rightbar'), 3000, 0)
    expect(rightOwner().width).toBe(2100)
    expect(tracks(frame)[1]).toBe(2100)
    drag(handleFor(frame, 'rightbar'), 900, 3000)
    expect(rightOwner().width).toBe(300)
    expect(tracks(frame)[1]).toBe(300)
  })

  it('commits the pointerup coordinate and cancels its pending animation frame', () => {
    const { frame, instance } = mountFrame()
    const handle = handleFor(frame, 'sidebar')
    pointer(handle, 'pointerdown', 280)
    pointer(handle, 'pointermove', 320)
    pointer(handle, 'pointerup', 360)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(360)
    expect(animationFrames.size).toBe(0)
    act(flushFrames)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(360)
  })

  it('ignores uncaptured motion, secondary buttons, and a second pointer', () => {
    const { frame, instance } = mountFrame()
    const handle = handleFor(frame, 'sidebar')
    pointer(handle, 'pointermove', 500, 9)
    pointer(handle, 'pointerup', 500, 9)
    pointer(handle, 'pointercancel', 500, 9)
    pointer(handle, 'pointerdown', 500, 9, 2)
    expect(frame.dataset.dragging).toBeUndefined()
    pointer(handle, 'pointerdown', 280)
    pointer(handle, 'pointerdown', 500, 9)
    pointer(handle, 'pointermove', 500, 9)
    pointer(handle, 'pointerup', 500, 9)
    expect(animationFrames.size).toBe(0)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(280)
    pointer(handle, 'pointerup', 300)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(300)
  })

  it.each(['pointercancel', 'lostpointercapture'])('ends %s without committing queued motion', (event) => {
    const { frame, instance } = mountFrame()
    const handle = handleFor(frame, 'sidebar')
    pointer(handle, 'pointerdown', 280)
    pointer(handle, 'pointermove', 340)
    if (event === 'lostpointercapture') handle.releasePointerCapture(1)
    pointer(handle, event, 340)
    act(flushFrames)
    expect(instance.getSnapshot().layoutInfo.sidebar).toBe(280)
    expect(animationFrames.size).toBe(0)
    expect(frame.dataset.dragging).toBeUndefined()
    expect(handle.hasPointerCapture(1)).toBe(false)
  })

  it.each(['fullscreen', 'close', 'unmount'])('cancels a pending drag on %s', (change) => {
    const { frame, instance, unmount } = mountFrame()
    act(() => { instance.actions.openRightbar(true, false) })
    const handle = handleFor(frame, 'rightbar')
    pointer(handle, 'pointerdown', 1248)
    pointer(handle, 'pointermove', 1000)
    act(() => {
      if (change === 'fullscreen') instance.actions.openRightbar(true, true)
      else if (change === 'close') instance.actions.closeRightbar()
      else unmount()
    })
    const settled = instance.getSnapshot()
    act(flushFrames)
    expect(instance.getSnapshot()).toBe(settled)
    expect(instance.getSnapshot().layoutInfo.rightbar).toBeNull()
    expect(animationFrames.size).toBe(0)
    expect(handle.hasPointerCapture(1)).toBe(false)
    if (change !== 'unmount') expect(frame.dataset.dragging).toBeUndefined()
  })
})

describe('AppFrame frame measurement lifecycle', () => {
  it('coalesces observer reports and publishes the latest frame measurement', () => {
    const { instance, rightOwner } = mountFrame()
    const observer = observers.at(-1)!
    act(() => {
      frameWidth = 900
      observer.fire()
      frameWidth = 1200
      observer.fire()
    })
    expect(animationFrames.size).toBe(1)
    expect(instance.getSnapshot().layoutInfo.viewportWidth).toBe(1920)
    act(flushFrames)
    expect(instance.getSnapshot().layoutInfo.viewportWidth).toBe(1200)
    expect(rightOwner().viewportWidth).toBe(1200)
    expect(instance.getSnapshot().layoutInfo.rightbar).toBeNull()
  })

  it('retains the last positive measurement while the frame is hidden', () => {
    const { instance, rightOwner } = mountFrame()
    resize(0)
    expect(instance.getSnapshot().layoutInfo.viewportWidth).toBe(1920)
    expect(rightOwner().viewportWidth).toBe(1920)
  })

  it('disconnects the observer and prevents queued or late reports after unmount', () => {
    const { instance, unmount } = mountFrame()
    const observer = observers.at(-1)!
    frameWidth = 800
    act(() => { observer.fire() })
    expect(animationFrames.size).toBe(1)
    unmount()
    expect(observer.disconnected).toBe(true)
    expect(animationFrames.size).toBe(0)
    act(() => { observer.fire(); flushFrames() })
    expect(instance.getSnapshot().layoutInfo.viewportWidth).toBe(1920)
    expect(animationFrames.size).toBe(0)
  })
})
