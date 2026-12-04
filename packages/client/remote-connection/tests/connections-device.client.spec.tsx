// @vitest-environment jsdom
/** The Connections device card: addresses, remote switch, and the Tailscale hint. */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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

function renderCard(overrides: Partial<RemoteConnectionState> = {}) {
  const connections = createSnapshotStore({ status, phase: 'ready' as const, pendingRemote: false })
  const remote = createSnapshotStore<RemoteConnectionState>({
    deployment: { url: 'http://127.0.0.1:3193/', availability: 'unreachable-host', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    phase: 'ready', ticket: null, error: null, remainingSeconds: 0, retainDetails: false, ...overrides,
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('remoteConnection', { en, zh })
  locale.setLocale('en')
  const t = locale.bind('remoteConnection')
  const setRemote = vi.fn()
  const reloadConnections = vi.fn()
  const props = {
    t, setRemote, reloadConnections, pairsAvailable: false,
    useConnections: bindSnapshotSelector(connections), useRemoteConnection: bindSnapshotSelector(remote),
  } as unknown as RemoteConnectionContentProps & {
    t: typeof t
    setRemote: typeof setRemote
    reloadConnections: typeof reloadConnections
    pairsAvailable: boolean
  }
  render(createElement(ConnectionsDeviceCard, props))
  return { setRemote, reloadConnections, connections, remote }
}

describe('Connections device card', () => {
  it('lists every reachable address and warns about plain HTTP on LAN', () => {
    renderCard()
    expect(screen.getByRole('region', { name: en.deviceTitle })).toBeTruthy()
    expect(screen.getByText('http://192.168.1.50:3193')).toBeTruthy()
    expect(screen.getByText('http://127.0.0.1:3193')).toBeTruthy()
    expect(screen.getByText(en.lanPlainHttp)).toBeTruthy()
    expect(screen.getByText(en.tailscaleReady)).toBeTruthy()
  })

  it('flips the remote switch and reloads on demand', () => {
    const { setRemote, reloadConnections } = renderCard()
    fireEvent.click(screen.getByRole('button', { name: en.remoteDisable }))
    expect(setRemote).toHaveBeenCalledWith(false)
    fireEvent.click(screen.getByRole('button', { name: en.reload }))
    expect(reloadConnections).toHaveBeenCalled()
  })

  it('renders one QR per address once an invitation exists', () => {
    renderCard({ phase: 'pending', ticket: { id: 't' as never, url: 'http://127.0.0.1:3193/?login=qr#secret', lifetimeMs: 120_000 } })
    expect(screen.getAllByRole('img', { name: `${en.qr}: LAN` })).toHaveLength(1)
    expect(screen.getAllByRole('img', { name: `${en.qr}: This device` })).toHaveLength(1)
  })
})
