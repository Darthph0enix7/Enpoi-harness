// @vitest-environment jsdom
/** The compact Connections device card and its single on-demand QR sheet. */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ConnectionsDeviceCard } from '../src/client/ConnectionsDeviceCard.tsx'
import type { ConnectionsStatusView } from '../src/client/connections-model.ts'
import type { RemoteConnectionContentProps } from '../src/client/slots.ts'
import type { RemoteConnectionState } from '../src/client/remote-connection-controller.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const status: ConnectionsStatusView = {
  remote: { enabled: true, applied: true, restartRequired: false, restarting: false },
  listeners: [{ host: '127.0.0.1', port: 3193, protocol: 'http', kind: 'loopback', url: 'http://127.0.0.1:3193' }],
  lan: { addresses: ['192.168.1.50'] },
  tailscale: { installed: true, running: true, loggedIn: true, ips: ['100.64.0.9'], served: false },
  addresses: [
    { kind: 'lan', label: 'LAN', host: '192.168.1.50', port: 3193, url: 'http://192.168.1.50:3193', reachable: true, rank: 0 },
    { kind: 'loopback', label: 'This device', host: '127.0.0.1', port: 3193, url: 'http://127.0.0.1:3193', reachable: true, rank: 1 },
  ],
  warning: 'lan-plain-http',
  updatedAt: 1,
}

function renderCard(overrides: Partial<RemoteConnectionState> = {}, statusOverrides: Partial<ConnectionsStatusView> = {}) {
  const connections = createSnapshotStore({ status: { ...status, ...statusOverrides }, phase: 'ready' as const, pendingRemote: false, restartRequested: false })
  const remote = createSnapshotStore<RemoteConnectionState>({
    deployment: { url: 'http://127.0.0.1:3193/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    phase: 'ready', ticket: null, error: null, remainingSeconds: 0, retainDetails: false, ...overrides,
  })
  const link = createSnapshotStore({ url: 'http://127.0.0.1:3193/?token=private', phase: 'ready' as const, copied: false, notice: null, sequence: 0 })
  const approval = createSnapshotStore({ available: false, busy: false, notice: null, sequence: 0 })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('remoteConnection', { en, zh })
  locale.setLocale('en')
  const t = locale.bind('remoteConnection')
  const actions = {
    setRemote: vi.fn(), reloadConnections: vi.fn(), create: vi.fn(), cancel: vi.fn(), copyLink: vi.fn(),
    reload: vi.fn(), reloadLink: vi.fn(), dismissCopyNotice: vi.fn(), decide: vi.fn(), dismiss: vi.fn(),
  }
  const props = {
    ...actions, t,
    useConnections: bindSnapshotSelector(connections),
    useRemoteConnection: bindSnapshotSelector(remote),
    useLoginLink: bindSnapshotSelector(link),
    useApproval: bindSnapshotSelector(approval),
    useResource: vi.fn(() => ({ status: 'live', value: { requests: [], pollIntervalMs: 1000 }, failure: undefined })),
    usePairs: bindSnapshotSelector(createSnapshotStore({ pending: [] })),
    accept: vi.fn(), deny: vi.fn(),
  } as unknown as RemoteConnectionContentProps & { t: typeof t } & typeof actions
  render(createElement(ConnectionsDeviceCard, props))
  return { ...actions, connections, remote, link }
}

describe('Connections device card', () => {
  it('shows a status chip, the primary address, compact other addresses, and the hint', () => {
    renderCard()
    expect(screen.getByRole('region', { name: en.deviceTitle })).toBeTruthy()
    expect(screen.getByText(en.statusLan)).toBeTruthy()
    expect(screen.getByText('http://192.168.1.50:3193')).toBeTruthy()
    expect(screen.getByText('http://127.0.0.1:3193')).toBeTruthy()
    expect(screen.getByText(en.lanPlainHttpShort)).toBeTruthy()
    expect(screen.queryByText(en.tailscaleReady)).toBeNull()
  })

  it('confirms the restart inline before flipping the remote switch', () => {
    const { setRemote } = renderCard()
    fireEvent.click(screen.getByRole('switch', { name: en.remoteSwitchLabel }))
    expect(setRemote).not.toHaveBeenCalled()
    expect(screen.getByText(en.remoteDisableConfirm)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.restartConfirm }))
    expect(setRemote).toHaveBeenCalledWith(false)
  })

  it('shows exactly one QR in the sheet, switching between reachable addresses', () => {
    renderCard({ phase: 'pending', ticket: { id: 't' as never, url: 'http://127.0.0.1:3193/?login=qr#secret', lifetimeMs: 120_000 } })
    expect(screen.queryByRole('img')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.showQr }))
    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: en.qrSheetTitle })).toBeTruthy()
    // The address choice is one compact select (a segmented row clipped long names).
    const picker = screen.getByRole('combobox', { name: en.qrAddressLabel }) as HTMLSelectElement
    const local = [...picker.options].find(option => option.textContent?.startsWith('This device'))
    fireEvent.change(picker, { target: { value: local?.value } })
    expect(screen.getAllByRole('img')).toHaveLength(1)
    expect(screen.getByRole('img', { name: `${en.qr}: This device` })).toBeTruthy()
  })

  it('masks a token-bearing address until revealed', () => {
    renderCard({}, {
      addresses: [
        { kind: 'lan', label: 'LAN', host: '192.168.1.50', port: 3193, url: 'http://192.168.1.50:3193', loginUrl: 'http://192.168.1.50:3193/?token=secret-value', reachable: true, rank: 0 },
      ],
    })
    expect(screen.queryByText('secret-value', { exact: false })).toBeNull()
    expect(screen.getByText(/••••••/u)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.revealToken }))
    expect(screen.getByText('http://192.168.1.50:3193/?token=secret-value')).toBeTruthy()
  })

  it('omits the hint when Tailscale is serving, and folds sign-in into the sheet', () => {
    // A served Host with the Remote switch off is "Tailscale (UI only)": the
    // tailnet serves the operator UI, but no LAN listener exists.
    const { create } = renderCard({}, {
      remote: { enabled: false, applied: false, restartRequired: false, restarting: false },
      listeners: [{ host: '127.0.0.1', port: 3193, protocol: 'http', kind: 'loopback', url: 'http://127.0.0.1:3193' }],
      lan: { addresses: [] },
      addresses: [{ kind: 'loopback', label: 'This device', host: '127.0.0.1', port: 3193, url: 'http://127.0.0.1:3193', reachable: true, rank: 0 }],
      tailscale: { installed: true, running: true, loggedIn: true, ips: [], served: true, url: 'https://host.tail.ts.net' },
      warning: undefined as never,
    })
    expect(screen.queryByText(en.lanPlainHttpShort)).toBeNull()
    expect(screen.getByText(en.statusTailscale)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.showQr }))
    const sheet = screen.getByRole('dialog', { name: en.qrSheetTitle })
    expect(within(sheet).getByRole('heading', { name: en.qrSignInTitle })).toBeTruthy()
    fireEvent.click(within(sheet).getByRole('button', { name: en.qrSignInCreate }))
    expect(create).toHaveBeenCalledOnce()
  })
})
