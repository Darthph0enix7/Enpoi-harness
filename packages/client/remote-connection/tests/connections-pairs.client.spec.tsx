// @vitest-environment jsdom
/** The compact paired-device list, its ⋯ menu, and the two-tab pair sheet. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { ConnectionsPairs } from '../src/client/ConnectionsPairs.tsx'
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

describe('paired-device panel', () => {
  it('renders compact rows with a fingerprint short, last seen, and a ⋯ menu', async () => {
    const { props } = setup()
    render(<ConnectionsPairs {...props} />)
    expect(await screen.findByText('Pixel 9')).toBeTruthy()
    expect(screen.getByText('a1b2 c3d4 e5f6')).toBeTruthy()
    expect(screen.getByText(en.lastSeen.replace('{time}', new Date(pair.lastSeen).toLocaleString()))).toBeTruthy()
    expect(screen.getByRole('button', { name: en.more })).toBeTruthy()
    expect(screen.getByRole('button', { name: en.pairDevice })).toBeTruthy()
  })

  it('opens the pair sheet, switches tabs, and joins with a pasted code', async () => {
    const { fetch, props } = setup()
    render(<ConnectionsPairs {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: en.pairDevice }))
    const sheet = await screen.findByRole('dialog', { name: en.pairSheetTitle })
    const tabs = within(sheet).getByRole('tablist', { name: en.pairTabs })
    fireEvent.click(within(tabs).getByRole('tab', { name: en.enterCode }))
    const input = within(sheet).getByRole('textbox')
    fireEvent.change(input, { target: { value: 'enpoi-pair:v1:join-me' } })
    fireEvent.click(within(sheet).getByRole('button', { name: en.join }))
    await waitFor(() => {
      expect(fetch.mock.calls.some(([input]) => (input as URL).pathname === '/api/connections.pairs/join')).toBe(true)
    })
  })

  it('shows a code with one QR on the Show tab and mints another code', async () => {
    const { fetch, props } = setup()
    render(<ConnectionsPairs {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: en.pairDevice }))
    const sheet = await screen.findByRole('dialog', { name: en.pairSheetTitle })
    expect(within(sheet).getByRole('img', { name: en.pairCodeTitle })).toBeTruthy()
    expect(within(sheet).getByText('enpoi-pair:v1:test-code')).toBeTruthy()
    expect(within(sheet).getByRole('timer')).toBeTruthy()
    fireEvent.click(within(sheet).getByRole('button', { name: en.regenerateCode }))
    await waitFor(() => {
      expect(fetch.mock.calls.filter(([input]) => (input as URL).pathname === '/api/connections.pairs/invite')).toHaveLength(2)
    })
  })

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

  it('renames from the ⋯ menu and re-keys from the same menu', async () => {
    const { fetch, props } = setup()
    render(<ConnectionsPairs {...props} />)
    fireEvent.click(await screen.findByRole('button', { name: en.more }))
    fireEvent.click(await screen.findByRole('menuitem', { name: en.rename }))
    const rename = await screen.findByRole('dialog', { name: en.renameTitle })
    fireEvent.change(within(rename).getByRole('textbox'), { target: { value: 'Kitchen phone' } })
    fireEvent.click(within(rename).getByRole('button', { name: en.renameSave }))
    await waitFor(() => {
      expect(fetch.mock.calls.some(([input]) => (input as URL).pathname === '/api/connections.pairs/rename')).toBe(true)
    })
    fireEvent.click(screen.getByRole('button', { name: en.more }))
    fireEvent.click(await screen.findByRole('menuitem', { name: en.rekey }))
    await waitFor(() => {
      expect(fetch.mock.calls.some(([input]) => (input as URL).pathname === '/api/connections.pairs/rekey')).toBe(true)
    })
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
