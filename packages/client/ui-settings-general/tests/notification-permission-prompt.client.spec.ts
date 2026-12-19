/**
 * Desktop-notification permission prompt: default-on settings re-ask once on
 * the next user gesture, a dismissible chip surfaces the explicit Allow
 * action, denied browsers are never re-asked, an off preference silences the
 * prompt, and a revert back to 'default' re-arms both paths.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NotificationPermissionState } from '../src/client/notifications.ts'
import {
  NotificationPermissionPrompt, type NotificationPermissionPromptDeps,
} from '../src/client/notification-permission-prompt.ts'

function harness(options: {
  permission?: NotificationPermissionState
  result?: NotificationPermissionState | (() => Promise<NotificationPermissionState>)
  enabled?: boolean
} = {}) {
  let permission = options.permission ?? 'default'
  let enabled = options.enabled ?? true
  const subscribed = new Set<() => void>()
  const gestures = new Set<() => void>()
  const requests: number[] = []
  const request = vi.fn(async () => {
    requests.push(requests.length + 1)
    const result = typeof options.result === 'function' ? await options.result() : (options.result ?? 'granted')
    permission = result
    return result
  })
  const deps: NotificationPermissionPromptDeps = {
    enabled: () => enabled,
    permission: () => permission,
    request,
    subscribe: (listener) => {
      subscribed.add(listener)
      return () => { subscribed.delete(listener) }
    },
    gestures: (listener) => {
      gestures.add(listener)
      return () => { gestures.delete(listener) }
    },
  }
  const prompt = new NotificationPermissionPrompt(deps)
  return {
    prompt, request, requests,
    setPermission(next: NotificationPermissionState) { permission = next },
    setEnabled(next: boolean) { enabled = next },
    notify() { for (const listener of subscribed) listener() },
    gesture() { for (const listener of gestures) listener() },
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe('NotificationPermissionPrompt', () => {
  it('shows the chip only for an enabled, undecided permission', () => {
    const h = harness()
    expect(h.prompt.store.getSnapshot()).toEqual({ visible: true, permission: 'default', enabled: true })
    h.setEnabled(false)
    h.notify()
    expect(h.prompt.store.getSnapshot().visible).toBe(false)
    h.setEnabled(true)
    h.notify()
    expect(h.prompt.store.getSnapshot().visible).toBe(true)
    for (const state of ['granted', 'denied', 'unsupported'] as const) {
      h.setPermission(state)
      h.notify()
      expect(h.prompt.store.getSnapshot()).toMatchObject({ visible: false, permission: state })
    }
    h.prompt.dispose()
    h.gesture()
    h.notify()
    expect(h.request).not.toHaveBeenCalled()
  })

  it('asks once on the next user gesture and never repeats while still undecided', async () => {
    const h = harness({ result: 'default' })
    h.gesture()
    h.gesture()
    await vi.waitFor(() => { expect(h.request).toHaveBeenCalledOnce() })
    await Promise.resolve()
    h.gesture()
    expect(h.request).toHaveBeenCalledOnce()
    expect(h.prompt.store.getSnapshot()).toMatchObject({ visible: true, permission: 'default' })
    h.prompt.dispose()
  })

  it('a granted gesture result hides the chip and does not ask on later gestures', async () => {
    const h = harness({ result: 'granted' })
    h.gesture()
    await vi.waitFor(() => { expect(h.prompt.store.getSnapshot()).toMatchObject({ visible: false, permission: 'granted' }) })
    h.gesture()
    expect(h.request).toHaveBeenCalledOnce()
    h.prompt.dispose()
  })

  it('never asks a denied browser and never asks while the setting is off', () => {
    const denied = harness({ permission: 'denied' })
    denied.gesture()
    expect(denied.request).not.toHaveBeenCalled()
    expect(denied.prompt.store.getSnapshot().visible).toBe(false)
    denied.prompt.dispose()

    const off = harness({ enabled: false })
    off.gesture()
    expect(off.request).not.toHaveBeenCalled()
    expect(off.prompt.store.getSnapshot().visible).toBe(false)
    off.prompt.dispose()
  })

  it('dismiss hides the chip until the permission reverts from granted back to default', async () => {
    const h = harness()
    h.prompt.dismiss()
    expect(h.prompt.store.getSnapshot().visible).toBe(false)
    h.notify()
    expect(h.prompt.store.getSnapshot().visible).toBe(false)

    // Granted → default revert (browser restart / session grant expiry) re-arms.
    h.setPermission('granted')
    h.notify()
    h.setPermission('default')
    h.notify()
    expect(h.prompt.store.getSnapshot().visible).toBe(true)

    // The re-armed epoch allows one more automatic gesture request.
    h.request.mockResolvedValueOnce('default')
    h.gesture()
    await vi.waitFor(() => { expect(h.request).toHaveBeenCalledOnce() })
    h.prompt.dispose()
  })

  it('explicit Allow requests permission and shares an in-flight gesture request', async () => {
    let resolve: ((state: NotificationPermissionState) => void) | undefined
    const h = harness({ result: () => new Promise((done) => { resolve = done }) })
    h.gesture()
    const allowed = h.prompt.allow()
    expect(h.request).toHaveBeenCalledOnce()
    resolve?.('granted')
    await allowed
    await vi.waitFor(() => { expect(h.prompt.store.getSnapshot()).toMatchObject({ visible: false, permission: 'granted' }) })
    h.prompt.dispose()

    const direct = harness()
    await direct.prompt.allow()
    expect(direct.request).toHaveBeenCalledOnce()
    expect(direct.prompt.store.getSnapshot()).toMatchObject({ visible: false, permission: 'granted' })
    await direct.prompt.allow()
    expect(direct.request).toHaveBeenCalledOnce()
    direct.prompt.dispose()
  })
})
