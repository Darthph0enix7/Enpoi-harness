// @vitest-environment jsdom
/**
 * Browser boundary for desktop notifications: secure-context/permission
 * mapping, gesture permission request, focus and visibility listeners, the
 * Notification sink click wiring, and storage/focus fallbacks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  browserLocalStorage, browserNotificationPermission, browserVisibleAndFocused,
  focusBrowserWindow, requestBrowserNotificationPermission, showBrowserNotification,
  watchBrowserFocus, watchUserGesture,
} from '../src/client/notification-browser.ts'

interface FakeNotification {
  title: string
  options: { body?: string; tag?: string } | undefined
  onclick: (() => void) | null
  close: ReturnType<typeof vi.fn>
}

function installNotification(permission: NotificationPermission, request: () => Promise<NotificationPermission>, failConstruct = false) {
  const instances: FakeNotification[] = []
  class NotificationStub {
    static permission = permission
    static requestPermission = vi.fn(request)
    readonly title: string
    readonly options: { body?: string; tag?: string } | undefined
    onclick: (() => void) | null = null
    close = vi.fn()
    constructor(title: string, options?: { body?: string; tag?: string }) {
      if (failConstruct) throw new Error('blocked')
      this.title = title
      this.options = options
      instances.push(this)
    }
  }
  vi.stubGlobal('Notification', NotificationStub)
  return { instances, NotificationStub }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('browser notification boundary', () => {
  it('maps secure-context and permission states', () => {
    installNotification('granted', async () => 'granted')
    expect(browserNotificationPermission()).toBe('granted')
    installNotification('denied', async () => 'denied')
    expect(browserNotificationPermission()).toBe('denied')
    installNotification('default', async () => 'default')
    expect(browserNotificationPermission()).toBe('default')
    vi.stubGlobal('Notification', undefined)
    expect(browserNotificationPermission()).toBe('unsupported')
    installNotification('granted', async () => 'granted')
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true })
    expect(browserNotificationPermission()).toBe('unsupported')
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
  })

  it('requests permission only through the explicit call and fails safe', async () => {
    installNotification('default', async () => 'granted')
    expect(await requestBrowserNotificationPermission()).toBe('granted')
    installNotification('default', async () => 'denied')
    expect(await requestBrowserNotificationPermission()).toBe('denied')
    installNotification('default', async () => 'default')
    expect(await requestBrowserNotificationPermission()).toBe('default')
    installNotification('default', async () => { throw new Error('blocked') })
    expect(await requestBrowserNotificationPermission()).toBe('default')
    vi.stubGlobal('Notification', undefined)
    expect(await requestBrowserNotificationPermission()).toBe('unsupported')
  })

  it('raises a notification whose click activates and closes', () => {
    const { instances } = installNotification('granted', async () => 'granted')
    const onClick = vi.fn()
    showBrowserNotification({
      title: 'Fixer finished', body: 'Task\nmodel', tag: 't', sessionId: 's', turn: 2, outcome: 'completed',
    }, onClick)
    expect(instances).toHaveLength(1)
    expect(instances[0]).toMatchObject({ title: 'Fixer finished', options: { body: 'Task\nmodel', tag: 't' } })
    instances[0]?.onclick?.()
    expect(onClick).toHaveBeenCalledOnce()
    expect(instances[0]?.close).toHaveBeenCalledOnce()
    const throwing = installNotification('granted', async () => 'granted', true)
    expect(() => { showBrowserNotification({ title: 'x', body: '', tag: 't', sessionId: 's', turn: 1, outcome: 'completed' }, onClick) }).not.toThrow()
    expect(throwing.instances).toEqual([])
    vi.stubGlobal('Notification', undefined)
    expect(() => { showBrowserNotification({ title: 'x', body: '', tag: 't', sessionId: 's', turn: 1, outcome: 'completed' }, onClick) }).not.toThrow()
  })

  it('watches user gestures anywhere and ignores the permission-chip dismiss control', () => {
    const gesture = vi.fn()
    const dispose = watchUserGesture(gesture)
    window.dispatchEvent(new Event('pointerdown'))
    window.dispatchEvent(new Event('keydown'))
    expect(gesture).toHaveBeenCalledTimes(2)
    const dismiss = document.createElement('button')
    dismiss.setAttribute('data-notification-permission-dismiss', '')
    const icon = document.createElement('span')
    dismiss.appendChild(icon)
    document.body.appendChild(dismiss)
    icon.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    dismiss.dispatchEvent(new Event('keydown', { bubbles: true }))
    expect(gesture).toHaveBeenCalledTimes(2)
    dispose()
    window.dispatchEvent(new Event('pointerdown'))
    expect(gesture).toHaveBeenCalledTimes(2)
    dismiss.remove()
  })

  it('watches visibility and focus, reports visible+focused, and focuses the window', () => {
    const changed = vi.fn()
    const dispose = watchBrowserFocus(changed)
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('blur'))
    expect(changed).toHaveBeenCalledTimes(3)
    dispose()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(changed).toHaveBeenCalledTimes(3)
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    focusBrowserWindow()
    expect(focus).toHaveBeenCalledOnce()
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    expect(browserVisibleAndFocused()).toBe(true)
    hasFocus.mockReturnValue(false)
    expect(browserVisibleAndFocused()).toBe(false)
    expect(browserLocalStorage()).toBe(localStorage)
  })
})
