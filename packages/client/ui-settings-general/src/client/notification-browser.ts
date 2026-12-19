/**
 * Browser boundary for desktop notifications: permission state and gesture
 * request, focus/visibility watching, secure-context support detection, the
 * Notification constructor sink, and localStorage access.
 */
import type { NotificationPermissionState } from './notifications.ts'
import type { KeyValueStorage } from './notifications.ts'
import type { ShownNotification } from './notification-center.ts'

interface BrowserNotificationConstructor {
  new (title: string, options?: { body?: string; tag?: string }): {
    onclick: (() => void) | null
    close(): void
  }
  readonly permission: NotificationPermission
  requestPermission(): Promise<NotificationPermission>
}

function constructorOf(): BrowserNotificationConstructor | undefined {
  const candidate = (globalThis as { Notification?: BrowserNotificationConstructor }).Notification
  return candidate
}

/**
 * Map the browser permission into the notification engine's state.
 * @returns unsupported in non-secure contexts or without the API, else the browser permission.
 */
export function browserNotificationPermission(): NotificationPermissionState {
  if (typeof window !== 'undefined' && typeof window.isSecureContext === 'boolean' && !window.isSecureContext) return 'unsupported'
  const api = constructorOf()
  if (api === undefined) return 'unsupported'
  const permission = api.permission
  return permission === 'granted' ? 'granted' : permission === 'denied' ? 'denied' : 'default'
}

/**
 * Request permission from an explicit user gesture.
 * @returns the resulting permission state.
 */
export async function requestBrowserNotificationPermission(): Promise<NotificationPermissionState> {
  if (browserNotificationPermission() === 'unsupported') return 'unsupported'
  const api = constructorOf()
  if (api === undefined) return 'unsupported'
  try {
    const result = await api.requestPermission()
    return result === 'granted' ? 'granted' : result === 'denied' ? 'denied' : 'default'
  } catch {
    return browserNotificationPermission()
  }
}

/**
 * Observe the next explicit user activation anywhere in the app. Pointer and
 * key events are the browser's transient-activation gestures; capture ensures
 * a later stopPropagation cannot hide the gesture from the permission prompt.
 * @param gesture - called once per gesture event.
 * @returns disposer removing the listeners.
 */
export function watchUserGesture(gesture: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  // Dismissing the permission chip is itself a gesture; never turn that click
  // into the very permission prompt the user just declined.
  const onGesture = (event: Event): void => {
    const target = event.target
    if (target instanceof Element && target.closest('[data-notification-permission-dismiss]') !== null) return
    gesture()
  }
  window.addEventListener('pointerdown', onGesture, true)
  window.addEventListener('keydown', onGesture, true)
  return () => {
    window.removeEventListener('pointerdown', onGesture, true)
    window.removeEventListener('keydown', onGesture, true)
  }
}

/**
 * Observe tab visibility and window focus changes.
 * @param changed - called after each change.
 * @returns disposer removing the listeners.
 */
export function watchBrowserFocus(changed: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  document.addEventListener('visibilitychange', changed)
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', changed)
    window.addEventListener('blur', changed)
  }
  return () => {
    document.removeEventListener('visibilitychange', changed)
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', changed)
      window.removeEventListener('blur', changed)
    }
  }
}

/**
 * Whether this tab is visible and focused.
 * @returns true only for a visible, focused document.
 */
export function browserVisibleAndFocused(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()
}

/**
 * Raise a real browser notification; clicking it runs the activation callback.
 * @param shown - formatted notification payload.
 * @param onClick - activation callback for the notification click.
 */
export function showBrowserNotification(shown: ShownNotification, onClick: () => void): void {
  const api = constructorOf()
  if (api === undefined) return
  try {
    const notification = new api(shown.title, { body: shown.body, tag: shown.tag })
    notification.onclick = () => {
      onClick()
      try {
        notification.close()
      } catch {
        // Closing an already-closed notification is harmless.
      }
    }
  } catch {
    // Non-secure context or blocked permission: nothing to show.
  }
}

/**
 * Browser localStorage when usable, otherwise undefined.
 * @returns key-value storage accessor result.
 */
export function browserLocalStorage(): KeyValueStorage | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    return localStorage
  } catch {
    return undefined
  }
}

/** Focus the browser window, ignoring platform refusals. */
export function focusBrowserWindow(): void {
  try {
    if (typeof window !== 'undefined') window.focus()
  } catch {
    // Window focus can be refused; activation still opens the session.
  }
}
