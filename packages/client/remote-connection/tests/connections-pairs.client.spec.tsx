// @vitest-environment jsdom
/** The compact paired-device list, its ⋯ menu, and the two-tab pair sheet. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { ConnectionsPendingToast } from '../src/client/ConnectionsPendingToast.tsx'
import { ConnectionsPairsController } from '../src/client/connections-controller.ts'
import { en, zh } from '../src/client/connections-locales.ts'
import { en as remoteEn, zh as remoteZh } from '../src/client/locales.ts'

afterEach(cleanup)

const pair = {
  deviceId: 'device-b',
  name: 'Pixel 9',
  alias: 'phone',
  fingerprint: 'a1b2c3d4e5f6a7b8',
  endpoints: [{ url: 'https://phone.tail.ts.net', kind: 'tailnet' as const }],
  lastSeen: Date.now() - 60_000,
  reachability: { 'https://phone.tail.ts.net': true },
  createdAt: 1,
}

const pending = {
  requestId: 'request-1',
  deviceId: 'device-c',
  deviceName: 'Laptop',
  fingerprint: '9988776655443322',
  endpoints: [],
  expiresAt: Date.now() + 60_000,
}

const list = {
  deviceId: 'device-a',
  deviceName: 'This Host',
  fingerprint: '0011223344556677',
  endpoints: [],
  pairs: [pair],
}

function fakeFetch(values: Record<string, unknown>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof URL ? input : new URL(String(input), 'http://localhost/')
    const endpoint = decodeURIComponent(url.pathname).replace(/^\/api\//u, '')
    return {
      ok: true,
      status: 200,
      json: async () => ({ result: { ok: true, value: values[endpoint] } }),
    } as unknown as Response
  })
}

function setup(values: Record<string, unknown> = {}) {
  const fetch = fakeFetch({
    'connections.pairs/list': list,
    'connections.pairs/pending': [pending],
    'connections.pairs/invite': { token: 'enpoi-pair:v1:test-code', expiresAt: Date.now() + 600_000 },
    'connections.pairs/join': { hostName: 'Other', hostFingerprint: 'ffff0000' },
    'connections.pairs/accept': undefined,
    'connections.pairs/deny': undefined,
    'connections.pairs/remove': undefined,
    'connections.pairs/rename': undefined,
    'connections.pairs/rekey': undefined,
    ...values,
  })
  const controller = new ConnectionsPairsController(fetch as unknown as typeof globalThis.fetch)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('connections', { en, zh })
  locale.setLocale('en')
  const t = locale.bind('connections')
  const { hooks, ...actions } = controller.inject()
  const props = { ...actions, usePairs: bindSnapshotSelector(hooks.pairs), t }
  return { fetch, controller, props, actions, t }
}

describe('pair controller', () => {
  it('drops the consumed invite after accepting so the next sheet mints a fresh code', async () => {
    const { controller, actions } = setup()
    await controller.load()
    actions.invite()
    await waitFor(() => {
      expect(controller.store.getSnapshot().invite).toBe('enpoi-pair:v1:test-code')
    })
    actions.accept('request-1')
    await waitFor(() => {
      expect(controller.store.getSnapshot().invite).toBeNull()
    })
  })

  it('enters a waiting state after join and ends it when the device appears', async () => {
    const { controller, actions } = setup({ 'connections.pairs/join': { hostName: 'Pixel 9', hostFingerprint: 'a1b2c3d4' } })
    await controller.load()
    actions.join('enpoi-pair:v1:join-me')
    // `Pixel 9` (fingerprint a1b2…) is already in the list, so the wait ends on refresh.
    await waitFor(() => { expect(controller.store.getSnapshot().joining).toBeNull() })
  })

  it('saves the exec mode and reports a failure without changing the shown value', async () => {
    const calls: { endpoint: string; body: unknown }[] = []
    let mode: 'allow' | 'ask' = 'ask'
    const respond = (value: unknown) => ({
      ok: true, status: 200, json: async () => ({ result: { ok: true, value } }),
    }) as never
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(String(input), 'http://localhost/')
      const endpoint = decodeURIComponent(url.pathname).replace(/^\/api\//u, '')
      calls.push({ endpoint, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (endpoint === 'connections.pairs/setExecMode') {
        mode = 'allow'
        return respond({ pair: { ...pair, execMode: mode } })
      }
      return respond(endpoint === 'connections.pairs/list' ? { ...list, pairs: [{ ...pair, execMode: mode }] } : [])
    })
    const controller = new ConnectionsPairsController(fetch as never)
    const { hooks: _hooks, ...actions } = controller.inject()
    await controller.load()
    expect(controller.store.getSnapshot().pairs[0]?.execMode).toBe('ask')
    actions.setExecMode('device-b', 'allow')
    await waitFor(() => { expect(controller.store.getSnapshot().pairs[0]?.execMode).toBe('allow') })
    const call = calls.find(entry => entry.endpoint === 'connections.pairs/setExecMode')
    expect(call?.body).toMatchObject({ payload: { args: { request: { deviceId: 'device-b', mode: 'allow' } } } })

    const failing = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof URL ? input : new URL(String(input), 'http://localhost/')
      const endpoint = decodeURIComponent(url.pathname).replace(/^\/api\//u, '')
      if (endpoint === 'connections.pairs/setExecMode') {
        return { ok: true, status: 200, json: async () => ({ result: { ok: false, error: { message: 'offline' } } }) } as never
      }
      return respond(endpoint === 'connections.pairs/list' ? { ...list, pairs: [{ ...pair, execMode: 'ask' }] } : [])
    })
    const failingController = new ConnectionsPairsController(failing as never)
    const { hooks: _failingHooks, ...failingActions } = failingController.inject()
    await failingController.load()
    failingActions.setExecMode('device-b', 'allow')
    await waitFor(() => {
      expect(failingController.store.getSnapshot().execModeError).toEqual({ deviceId: 'device-b', message: 'offline' })
    })
    expect(failingController.store.getSnapshot().pairs[0]?.execMode).toBe('ask')
  })
})

describe('pending join toast', () => {
  it('shows the first request with accept and deny actions', async () => {
    const { props, actions } = setup()
    const accept = vi.fn()
    const deny = vi.fn()
    const toastCtx = new Context()
    onTestFinished(() => toastCtx.fiber.dispose())
    const toastLocale = new LocaleRuntime(toastCtx)
    toastLocale.register('remoteConnection', { en: remoteEn, zh: remoteZh })
    toastLocale.setLocale('en')
    const toastProps = {
      usePairs: props.usePairs, t: toastLocale.bind('remoteConnection'), accept, deny, load: actions.load,
    } as unknown as Parameters<typeof ConnectionsPendingToast>[0]
    render(<ConnectionsPendingToast {...toastProps} />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Laptop')
    expect(alert.textContent).toContain('9988 7766 5544')
    fireEvent.click(within(alert).getByRole('button', { name: en.accept }))
    expect(accept).toHaveBeenCalledWith('request-1')
  })
})
