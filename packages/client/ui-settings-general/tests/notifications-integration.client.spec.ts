// @vitest-environment jsdom
/**
 * Desktop notifications end-to-end through the assembled web client: the real
 * settings-general apply mounts NotificationCenter over the client's Remote
 * event stream and the browser Notification API. Covers turn-end and context
 * fold frames, single-tab leader election, focused-session suppression while
 * visible but delivery when hidden/blurred, and the default-permission gesture
 * ask that previously left permission at 'default' forever.
 */
import { afterEach, describe, expect, vi } from 'vitest'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  NOTIFICATION_LEADER_KEY, NOTIFICATION_SEEN_KEY,
} from '../src/client/notifications.ts'
import type { NotificationPermissionChipInjected } from '../src/client/NotificationPermissionChip.tsx'

const it = createClientTest({ roster: webApp })
const COLD_BOOT_TIMEOUT_MS = 60_000
const SESSION = SessionId('s-notify')

interface FakeInstance {
  readonly title: string
  readonly options: { body?: string; tag?: string } | undefined
  onclick: (() => void) | null
  readonly close: ReturnType<typeof vi.fn>
}

function installNotification(initial: NotificationPermission = 'granted') {
  const instances: FakeInstance[] = []
  class NotificationStub {
    static permission: NotificationPermission = initial
    static requestPermission = vi.fn(async (): Promise<NotificationPermission> => NotificationStub.permission)
    readonly title: string
    readonly options: { body?: string; tag?: string } | undefined
    onclick: (() => void) | null = null
    readonly close = vi.fn()
    constructor(title: string, options?: { body?: string; tag?: string }) {
      this.title = title
      this.options = options
      instances.push(this)
    }
  }
  vi.stubGlobal('Notification', NotificationStub)
  return { instances, NotificationStub }
}

function sessionListAnswer() {
  return ok({
    items: [{
      agentAvailable: true,
      sessionId: SESSION,
      updatedAt: 100,
      running: false,
      blank: false,
      projections: {
        kind: 'sequenced' as const,
        asOfSeq: 1,
        values: {
          title: 'Fix parser',
          agentPreset: 'orchestrator',
          modelSelection: {
            lastUsed: { provider: 'deepseek', model: 'deepseek-chat' },
            next: { provider: 'deepseek', model: 'deepseek-chat' },
          },
        },
      },
    }],
  })
}

function pushEvent(mock: RemoteMock, event: string, args: readonly unknown[]) {
  mock.streams.push('$events', { type: 'emit', event, args })
}

async function flushEvents(mock: RemoteMock) {
  await mock.streams.drained('$events')
  await new Promise<void>((resolve) => { setTimeout(resolve, 30) })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('desktop notifications through the assembled client', () => {
  it('delivers turn-end and context-fold frames from the Remote event stream once', async ({ mock, start }) => {
    localStorage.clear()
    const { instances, NotificationStub } = installNotification('granted')
    mock.unary('session/list', sessionListAnswer())
    const c = await start()
    await vi.waitFor(() => { expect(c.ctx.sessions.list.getSnapshot().byId[SESSION]).toBeDefined() })
    await mock.streams.opened('$events', 1)
    expect(JSON.parse(localStorage.getItem(NOTIFICATION_LEADER_KEY) ?? 'null')).toMatchObject({ tabId: expect.any(String) })

    pushEvent(mock, 'api-session/turn-end', [SESSION, 1, 'completed'])
    await vi.waitFor(() => { expect(instances).toHaveLength(1) })
    expect(instances[0]).toMatchObject({
      title: 'Orchestrator finished',
      options: { body: 'Fix parser\ndeepseek/deepseek-chat', tag: 'dsh-agent-s-notify-1' },
    })

    pushEvent(mock, 'api-session/context-fold', [SESSION, {
      compactionId: 'c1', status: 'finished', provider: 'deepseek', model: 'deepseek-chat',
      tokensBefore: 351_400, tokensAfter: 150_200,
    }])
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    expect(instances[1]).toMatchObject({
      title: 'Context Keeper finished — Fix parser',
      options: { body: 'deepseek/deepseek-chat · 351k→150k', tag: 'dsh-context-fold-s-notify-c1' },
    })

    // The same turn replay is deduped across the assembled event path.
    pushEvent(mock, 'api-session/turn-end', [SESSION, 1, 'completed'])
    await flushEvents(mock)
    expect(instances).toHaveLength(2)
    expect(localStorage.getItem(NOTIFICATION_SEEN_KEY)).toContain('s-notify:1')
    expect(NotificationStub.requestPermission).not.toHaveBeenCalled()
    await c.unload('@deepseek-ai/dsh-client-ui-settings-general')
  }, COLD_BOOT_TIMEOUT_MS)

  it('suppresses the focused main session only while visible and focused', async ({ mock, start }) => {
    localStorage.clear()
    const { instances } = installNotification('granted')
    mock.unary('session/list', sessionListAnswer())
    let visibility: DocumentVisibilityState = 'visible'
    let focused = true
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    const hasFocus = vi.spyOn(document, 'hasFocus').mockImplementation(() => focused)
    const c = await start()
    await vi.waitFor(() => { expect(c.ctx.sessions.list.getSnapshot().byId[SESSION]).toBeDefined() })
    await mock.streams.opened('$events', 1)
    // Project the session as the main view (retaining through the real Session
    // service would open a history follow stream this focused test does not need).
    const store = c.ctx.sessions.list as unknown as {
      getSnapshot(): SessionListState
      set(next: SessionListState): void
    }
    const before = store.getSnapshot()
    const row = before.byId[SESSION]!
    store.set({
      ...before,
      byId: { ...before.byId, [SESSION]: { ...row, retainedBy: { ...row.retainedBy, mainView: 1 } } },
    })
    expect(store.getSnapshot().byId[SESSION]?.retainedBy.mainView).toBe(1)

    pushEvent(mock, 'api-session/turn-end', [SESSION, 2, 'completed'])
    await flushEvents(mock)
    expect(instances).toHaveLength(0)

    visibility = 'hidden'
    pushEvent(mock, 'api-session/turn-end', [SESSION, 3, 'completed'])
    await vi.waitFor(() => { expect(instances).toHaveLength(1) })
    expect(instances[0]?.options?.tag).toBe('dsh-agent-s-notify-3')

    visibility = 'visible'
    focused = false
    hasFocus.mockReturnValue(false)
    pushEvent(mock, 'api-session/turn-end', [SESSION, 4, 'completed'])
    await vi.waitFor(() => { expect(instances).toHaveLength(2) })
    expect(instances[1]?.options?.tag).toBe('dsh-agent-s-notify-4')

    await c.unload('@deepseek-ai/dsh-client-ui-settings-general')
  }, COLD_BOOT_TIMEOUT_MS)

  it('asks default permission on the next gesture, grants it, and then delivers notifications', async ({ mock, start }) => {
    localStorage.clear()
    const { instances, NotificationStub } = installNotification('default')
    NotificationStub.requestPermission.mockImplementation(async () => {
      NotificationStub.permission = 'granted'
      return 'granted'
    })
    mock.unary('session/list', sessionListAnswer())
    const c = await start()
    await vi.waitFor(() => { expect(c.ctx.sessions.list.getSnapshot().byId[SESSION]).toBeDefined() })
    await mock.streams.opened('$events', 1)

    const entry = c.ctx.slots.entries('shell.overlay').find(row => row.options.id === 'desktop-notification-permission')
    expect(entry).toBeDefined()
    const injected = entry!.inject!() as unknown as NotificationPermissionChipInjected
    expect(injected.hooks.prompt.getSnapshot()).toMatchObject({ visible: true, permission: 'default', enabled: true })
    expect(NotificationStub.requestPermission).not.toHaveBeenCalled()

    // Any user gesture is the activation browsers require for requestPermission.
    window.dispatchEvent(new Event('pointerdown'))
    await vi.waitFor(() => { expect(NotificationStub.requestPermission).toHaveBeenCalledOnce() })
    await vi.waitFor(() => {
      expect(injected.hooks.prompt.getSnapshot()).toMatchObject({ visible: false, permission: 'granted' })
    })

    // The same gesture refreshed the settings snapshot, so delivery now passes.
    pushEvent(mock, 'api-session/turn-end', [SESSION, 5, 'completed'])
    await vi.waitFor(() => { expect(instances).toHaveLength(1) })
    expect(instances[0]?.title).toBe('Orchestrator finished')
    await c.unload('@deepseek-ai/dsh-client-ui-settings-general')
  }, COLD_BOOT_TIMEOUT_MS)
})
