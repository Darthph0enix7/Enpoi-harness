// @vitest-environment jsdom
/** Early page script: memory-only storage, generic title, and disabled notifications. */
import { describe, expect, it } from 'vitest'
import { EPHEMERAL_BROWSER_GLOBAL, EPHEMERAL_BROWSER_SCRIPT } from '../src/ephemeral-browser.ts'

function runScript(): void {
  // The script is injected as a classic inline script in the served head.
  // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call -- evaluate the exact injected script text
  new Function(EPHEMERAL_BROWSER_SCRIPT)()
}

describe('ephemeral browser script', () => {
  it('replaces localStorage and sessionStorage with memory-only stores', () => {
    const originalLocal = window.localStorage
    const originalSession = window.sessionStorage
    runScript()
    expect((globalThis as Record<string, unknown>)[EPHEMERAL_BROWSER_GLOBAL]).toBe(true)
    expect(window.localStorage).not.toBe(originalLocal)
    expect(window.sessionStorage).not.toBe(originalSession)

    window.localStorage.setItem('draft', 'private draft')
    window.sessionStorage.setItem('settings', 'private settings')
    expect(window.localStorage.getItem('draft')).toBe('private draft')
    expect(window.sessionStorage.getItem('settings')).toBe('private settings')
    expect(window.localStorage.length).toBe(1)
    expect(window.localStorage.key(0)).toBe('draft')
    // The browser's real stores never received the values.
    expect(originalLocal.getItem('draft')).toBeNull()
    expect(originalSession.getItem('settings')).toBeNull()

    window.localStorage.removeItem('draft')
    expect(window.localStorage.getItem('draft')).toBeNull()
    window.localStorage.setItem('a', '1')
    window.localStorage.clear()
    expect(window.localStorage.length).toBe(0)
  })

  it('is idempotent and keeps the document title generic', () => {
    document.head.innerHTML = '<title>Enpoi Harness</title>'
    runScript()
    const storage = window.localStorage
    runScript()
    expect(window.localStorage).toBe(storage)
    document.title = 'Secret session title'
    expect(document.title).toBe('Enpoi Harness')
  })

  it('disables browser notifications', async () => {
    runScript()
    const NotificationApi = (globalThis as { Notification?: { permission: string; requestPermission(): Promise<string> } }).Notification
    expect(NotificationApi?.permission).toBe('denied')
    await expect(NotificationApi?.requestPermission()).resolves.toBe('denied')
  })
})
