// @vitest-environment jsdom
/** Generated Remote methods and settings registrations leave with the plugin fiber. */
import { Context } from '@deepseek-ai/cordis'
import { createElement, Fragment, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSlotRenderer, StaticRemoteAccess } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel, type PropsRenderSlots, type StandardSourceBinding } from '@deepseek-ai/dsh-client-ui-slots'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { apply as gatewayApply, inject as gatewayInject } from '@deepseek-ai/dsh-api-gateway/client'
import { apply as resourcesApply, inject as resourcesInject } from '@deepseek-ai/dsh-client-resources/client'
import type { PairingRequestId } from '../src/types.ts'
import type { PairingInjected } from '../src/client/PairingRequests.tsx'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { RemoteConnectionContentProps, RemoteConnectionExtensionProps } from '@deepseek-ai/dsh-client-remote-connection/client'
import { zh } from '../src/client/locales.ts'
import { zh as stickZh } from '../src/client/stick-access-locales.ts'
import { apply, inject } from '../src/client/index.ts'

vi.mock('@deepseek-ai/dsh-client-remote-connection/remote', async () => import('./remote-fixture.ts'))

afterEach(cleanup)


function Root({ renderSlot, close }: PropsRenderSlots<'settings.section' | 'shell.overlay'> & Pick<RemoteConnectionContentProps, 'close'>) {
  const [visible, setVisible] = useState(true)
  return createElement(Fragment, null,
    createElement('button', { onClick: () => { setVisible(value => !value) } }, 'Toggle settings'),
    visible ? renderSlot('settings.section', { close }) : null,
    renderSlot('shell.overlay', {}))
}

function Replacement({ useRemoteConnection, create, cancel, reload, close }: RemoteConnectionContentProps) {
  const { phase, ticket, remainingSeconds } = useRemoteConnection(state => state)
  return createElement('section', {
    'aria-label': 'Custom connection', 'data-phase': phase,
    'data-ticket': ticket?.id, 'data-seconds': remainingSeconds,
  },
  createElement('button', { onClick: create }, 'Create'),
  createElement('button', { onClick: cancel }, 'Cancel'),
  createElement('button', { onClick: reload }, 'Reload'),
  createElement('button', { onClick: close }, 'Close'))
}

const replacementPlugin = {
  inject: ['slots'],
  apply(ctx: Context) {
    ctx.slots.inject('settings.remoteConnection.content', () => ctx.slots.register({
      name: 'settings.remoteConnection.content', priority: -1,
    }, Replacement))
  },
}

function Extension({
  label, useRemoteConnection, useLoginLink, create, cancel, reloadLink, close,
}: RemoteConnectionExtensionProps & { label: string }) {
  const { phase, ticket } = useRemoteConnection(state => state)
  const link = useLoginLink(state => state.phase)
  return createElement('section', { 'aria-label': label, 'data-phase': phase, 'data-ticket': ticket?.id, 'data-link': link },
    createElement('input', { 'aria-label': 'Option value', defaultValue: '' }),
    createElement('button', { onClick: create }, 'Create invitation'),
    createElement('button', { onClick: cancel }, 'Cancel invitation'),
    createElement('button', { onClick: reloadLink }, 'Reload link'),
    createElement('button', { onClick: close }, 'Close settings'))
}

function extensionPlugin(id: string, order: number) {
  return {
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.slots.inject('settings.remoteConnection.extensions', () => ctx.slots.register({
        name: 'settings.remoteConnection.extensions', id, order, inject: () => ({ label: id }),
      }, Extension))
    },
  }
}

function PairingExtension({ useApproval, decide, dismiss }: RemoteConnectionExtensionProps) {
  const approval = useApproval(state => state)
  return createElement('section', { 'aria-label': 'Pairing extension' },
    createElement('output', { 'aria-label': 'Approval status' }, approval.available ? approval.notice ?? 'ready' : 'unavailable'),
    createElement('button', { disabled: !approval.available || approval.busy, onClick: () => { void decide('request-one' as PairingRequestId, 'allow') } }, 'Approve request'),
    createElement('button', { onClick: dismiss }, 'Dismiss approval'))
}

const pairingExtensionPlugin = {
  inject: ['slots'],
  apply(ctx: Context) {
    ctx.slots.inject('settings.remoteConnection.extensions', () => ctx.slots.register({
      name: 'settings.remoteConnection.extensions', id: 'pairing-options',
    }, PairingExtension))
  },
}

async function bench(call: ConnectionHandle['rpc']['call'], beforeMount?: (ctx: Context) => Promise<void>, allowed = true) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(TypertRegistry).await()
  // Connections status carries the addresses the compact page renders.
  const connectionsStatus = {
    remote: { enabled: true, applied: true, restartRequired: false, restarting: false },
    listeners: [], lan: { addresses: ['192.168.1.50'] },
    tailscale: { installed: true, running: true, loggedIn: true, ips: [], served: false },
    addresses: [
      { kind: 'lan', label: 'LAN', host: '192.168.1.50', port: 3193, url: 'http://192.168.1.50:3193', reachable: true, rank: 0 },
      { kind: 'loopback', label: 'This device', host: '127.0.0.1', port: 3193, url: 'http://127.0.0.1:3193', reachable: true, rank: 1 },
    ],
    updatedAt: 0,
  }
  const callWithConnections: ConnectionHandle['rpc']['call'] = (channel, endpoint, ...rest) =>
    endpoint === 'connections/status' || endpoint === 'connections/setRemote'
      ? Promise.resolve({ ok: true, value: connectionsStatus })
      : call(channel, endpoint, ...rest)
  ctx.provide('connection', {
    interactions: 'answer', isLoopback: true,
    openWebSocket: () => { throw new Error('This test uses in-process RPC') },
    generation: { getSnapshot: () => undefined, subscribe: () => () => {} },
    state: { getSnapshot: () => undefined, subscribe: () => () => {} },
    reconnect: () => {}, rpc: { call: callWithConnections },
    registerGenerationSource: () => () => {},
    start: () => ({ stop: () => {} }),
  } satisfies ConnectionHandle)
  await ctx.plugin({ inject: [...gatewayInject], apply: gatewayApply }).await()
  ctx.provide('remote.connections', {
    status: async () => ({ ok: true, value: connectionsStatus }),
    setRemote: async () => ({ ok: true, value: connectionsStatus }),
  } as never)
  await ctx.plugin(SlotRegistry).await()
  await ctx.plugin({ inject: [...resourcesInject], apply: resourcesApply }).await()
  new StaticRemoteAccess(ctx, () => allowed)
  const slots = ctx.get('slots') as SlotRegistry
  slots.install(createSlotRenderer())
  const absentSession = createSnapshotStore<StandardSourceBinding>({ key: undefined, hooks: {}, keyedHooks: {}, props: {} })
  slots.installScope('session', {
    current: absentSession, bindingSource: () => absentSession, renderArea: () => null,
  })
  const close = vi.fn()
  const disposeRoot = slots.register({
    name: 'root', children: { 'settings.section': { kind: 'list', scope: 'root' }, 'shell.overlay': { kind: 'list', scope: 'root' } }, inject: () => ({ close }),
  }, Root)
  onTestFinished(disposeRoot)
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  ctx.provide('locale', locale)
  slots.installLocale(locale)
  await beforeMount?.(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, locale, fiber, close }
}

/** Open the one QR sheet from the primary address row. */
async function openQr() {
  fireEvent.click(await screen.findByRole('button', { name: zh.showQr }))
  return await screen.findByRole('dialog', { name: zh.qrSheetTitle })
}

describe('remote connection settings registration', () => {
  it('keeps the Remote mounted without registering settings or polling in Desktop', async () => {
    vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
    onTestFinished(() => { vi.unstubAllGlobals() })
    const call = vi.fn<ConnectionHandle['rpc']['call']>()
    const { ctx, slots } = await bench(call)
    expect(slots.entries('settings.section')).toHaveLength(0)
    expect(slots.entries('shell.overlay')).toHaveLength(0)
    expect(call).not.toHaveBeenCalled()
    expect(ctx.get('remote.remoteConnection')).toBeDefined()
  })

  it('keeps one navigation entry and replaces the compact page together', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/pairingRequests' ? { requests: [], pollIntervalMs: 1000 }
        : endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
          : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const { ctx, slots, fiber } = await bench(call)
    render(createElement(Fragment, null, slots.renderSlot('root', {})))
    await screen.findByRole('region', { name: zh.deviceTitle })
    const sheet = await openQr()
    expect(within(sheet).getByRole('heading', { name: zh.qrSignInTitle })).toBeTruthy()
    expect(within(sheet).queryByRole('region', { name: zh['pairing.title'] })).toBeNull()
    expect(slots.entries('settings.section')).toHaveLength(1)
    const replacement = ctx.plugin(replacementPlugin)
    await act(async () => { await replacement.await() })
    expect(screen.queryByRole('region', { name: zh.deviceTitle })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('region', { name: 'Custom connection' })).toBeTruthy()
    expect(slots.entries('settings.section')).toHaveLength(1)
    await act(async () => { await replacement.dispose() })
    expect(await screen.findByRole('region', { name: zh.deviceTitle })).toBeTruthy()
    await act(async () => { await fiber.dispose() })
    expect(slots.entries('settings.remoteConnection.content')).toEqual([])
    expect(slots.entries('shell.overlay')).toEqual([])
  })

  it('registers localized content and removes the section and generated namespace when unloaded', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({ ok: true, value: endpoint === 'remoteConnection/loginUrl'
      ? 'https://host.example/?token=private' : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 } }))
    const { ctx, slots, locale, fiber } = await bench(call)
    await vi.waitFor(() => { expect(call).toHaveBeenCalledWith('/api', 'remoteConnection/status', { args: { id: null } }, expect.any(AbortSignal)) })
    const entry = slots.entries('settings.section')[0]!
    expect(entry.options.id).toBe('connections')
    const face = slots.spec('settings.remoteConnection.content')?.inject
    expect(typeof face?.create).toBe('function')
    expect(typeof face?.cancel).toBe('function')
    expect(typeof face?.reload).toBe('function')
    expect(typeof face?.copyLink).toBe('function')
    expect(typeof face?.reloadLink).toBe('function')
    expect(typeof face?.decide).toBe('function')
    expect(face?.hooks).toBeDefined()
    expect(slots.spec('settings.remoteConnection.extensions')?.inject).toBe(face)
    for (const [language, title] of Object.entries({
      zh: '连接', en: 'Connections', ja: '接続', es: 'Conexiones',
      fr: 'Connexions', de: 'Verbindungen', ru: 'Подключения', pt: 'Conexões',
    })) {
      if (language !== 'zh' && language !== 'en') {
        onTestFinished(locale.addLanguage({ id: language, label: language, fallback: 'en' }))
      }
      locale.setLocale(language)
      expect(resolveSlotLabel(entry.options.label)).toBe(title)
    }
    expect(ctx.get('remote.remoteConnection')).toBeDefined()
    await vi.waitFor(() => { expect(slots.entries('shell.overlay')).toHaveLength(4) })
    await fiber.dispose()
    expect(slots.entries('settings.section')).toEqual([])
    expect(slots.entries('settings.remoteConnection.content')).toEqual([])
    expect(slots.spec('settings.remoteConnection.content')).toBeUndefined()
    expect(slots.spec('settings.remoteConnection.extensions')).toBeUndefined()
    expect(ctx.get('remote.remoteConnection')).toBeUndefined()
    expect(slots.entries('shell.overlay')).toEqual([])
  })

  it('adds one QR seat and shares an invitation with ordered extension options', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => {
      if (endpoint === 'remoteConnection/pairingRequests') return { ok: true, value: { requests: [], pollIntervalMs: 60_000 } }
      if (endpoint === 'remoteConnection/loginUrl') return { ok: true, value: 'https://host.example/?token=private' }
      if (endpoint === 'remoteConnection/create') {
        return { ok: true, value: { id: 'extension-invitation', url: 'https://host.example/?login=qr#private', lifetimeMs: 120_000 } }
      }
      if (endpoint === 'remoteConnection/cancel') return { ok: true, value: 'cancelled' }
      return { ok: true, value: { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 60_000 } }
    })
    const { ctx, slots } = await bench(call)
    render(slots.renderSlot('root', {}))
    const sheet = await openQr()
    fireEvent.click(within(sheet).getByRole('button', { name: zh.qrSignInCreate }))
    const qr = await within(sheet).findByRole('img', { name: new RegExp(zh.qr) })
    const later = ctx.plugin(extensionPlugin('Later options', 20))
    await act(async () => { await later.await() })
    const laterRegion = screen.getByRole('region', { name: 'Later options' })
    fireEvent.change(within(laterRegion).getByRole('textbox'), { target: { value: 'Keep this draft' } })
    const earlier = ctx.plugin(extensionPlugin('Earlier options', 10))
    await act(async () => { await earlier.await() })
    const earlierRegion = screen.getByRole('region', { name: 'Earlier options' })
    expect(within(earlierRegion).getByRole('button', { name: 'Cancel invitation' })).toBeTruthy()
    expect(earlierRegion.dataset).toMatchObject({ phase: 'pending', ticket: 'extension-invitation', link: 'ready' })
    expect(laterRegion.dataset).toMatchObject({ phase: 'pending', ticket: 'extension-invitation', link: 'ready' })
    expect(within(sheet).getByRole('img', { name: new RegExp(zh.qr) })).toBe(qr)
    fireEvent.click(within(earlierRegion).getByRole('button', { name: 'Reload link' }))
    await vi.waitFor(() => { expect(call.mock.calls.filter(([, endpoint]) => endpoint === 'remoteConnection/loginUrl')).toHaveLength(2) })
    await act(async () => { await earlier.dispose() })
    expect(screen.queryByRole('region', { name: 'Earlier options' })).toBeNull()
    expect(within(laterRegion).getByRole('textbox')).toHaveProperty('value', 'Keep this draft')
    expect(within(sheet).getByRole('img', { name: new RegExp(zh.qr) })).toBe(qr)
    // One Devices card owns pairing and per-device sync; the sync seat stays
    // declared for external extensions but this plugin no longer fills it.
    expect(slots.entries('settings.connections.sync')).toHaveLength(0)
    expect(slots.entries('settings.connections.pairs')).toHaveLength(1)
  })

  it('shows the credential warning only after copying the login link in the sheet', async () => {
    const write = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    onTestFinished(() => {
      if (clipboardDescriptor === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
    })
    const url = 'https://host.example/?token=private-login-token'
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/pairingRequests' ? { requests: [], pollIntervalMs: 60_000 }
        : endpoint === 'remoteConnection/loginUrl' ? url
          : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const { slots } = await bench(call)
    render(slots.renderSlot('root', {}))
    const sheet = await openQr()
    expect(within(sheet).queryByText(zh.linkWarning)).toBeNull()
    fireEvent.click(within(sheet).getByRole('button', { name: zh.copyLink }))
    await screen.findByText(zh.linkCopied)
    expect(write).toHaveBeenCalledWith(url)
    expect(within(sheet).getByText(zh.linkWarning)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Toggle settings' }))
    expect(screen.getByRole('alert').textContent).toBe(zh.linkCopied)
  })

  it('shares owner approval with appended options across panel replacement', async () => {
    const decision = Promise.withResolvers<{ ok: true; value: 'approved' }>()
    onTestFinished(() => { decision.resolve({ ok: true, value: 'approved' }) })
    let approved = false
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => {
      if (endpoint === 'remoteConnection/decidePairing') {
        const result = await decision.promise
        approved = true
        return result
      }
      if (endpoint === 'remoteConnection/pairingRequests') return { ok: true, value: {
        requests: approved ? [] : [{ id: 'request-one', code: 'ABCD2345', authority: 'https://host.example', sourceIp: '192.0.2.17', expiresInMs: 60000 }],
        pollIntervalMs: 1000,
      } }
      return { ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 } }
    })
    const { ctx, slots } = await bench(call)
    const extension = ctx.plugin(pairingExtensionPlugin)
    await extension.await()
    render(createElement(Fragment, null, slots.renderSlot('root', {})))
    const sheet = await openQr()
    const approval = await within(sheet).findByRole('button', { name: zh['pairing.approve'] })
    const options = within(screen.getByRole('region', { name: 'Pairing extension' }))
    expect(options.getByRole('status', { name: 'Approval status' }).textContent).toBe('ready')
    fireEvent.click(options.getByRole('button', { name: 'Approve request' }))
    expect(approval.hasAttribute('disabled')).toBe(true)
    await act(async () => { decision.resolve({ ok: true, value: 'approved' }) })
    await screen.findByText(zh['pairing.approved'])
    expect(options.getByRole('status', { name: 'Approval status' }).textContent).toBe('approved')
    const replacement = ctx.plugin(replacementPlugin)
    await act(async () => { await replacement.await() })
    expect(screen.queryByRole('region', { name: zh['pairing.title'] })).toBeNull()
    expect(options.getByRole('status', { name: 'Approval status' }).textContent).toBe('approved')
    await act(async () => { await replacement.dispose() })
    await act(async () => { await extension.dispose() })
  })

  it('shows the owner USB section only when the owner namespace is mounted and the stick section only when the stick namespace is mounted', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const ownerStub = {
      status: async () => ({ ok: true, value: { relayUrl: '', relayActive: false, relayReady: false, stickCount: 0, pendingCount: 0, grantCount: 0 } }),
      listSticks: async () => ({ ok: true, value: [] }),
      listPending: async () => ({ ok: true, value: [] }),
      listGrants: async () => ({ ok: true, value: [] }),
    }
    const ownerBench = await bench(call, async (ctx) => { ctx.provide('remote.stickAccess', ownerStub as never) })
    await vi.waitFor(() => { expect(ownerBench.slots.entries('settings.connections.pairs').map(entry => entry.options.id)).toContain('stick-access-devices') })
    expect(ownerBench.slots.entries('settings.connections.pairs').map(entry => entry.options.id)).not.toContain('stick-access-stick')
    expect(ownerBench.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('stick-access-pending-toast')
    await ownerBench.fiber.dispose()
    const stickStub = {
      state: async () => ({ ok: true, value: { hasInvite: false, state: 'disconnected', card: 'enpoi-stick:v1:card', mode: 'allow', runningCommands: 0, pendingApprovals: 1 } }),
      listApprovals: async () => ({ ok: true, value: [] }),
    }
    const stickBench = await bench(call, async (ctx) => { ctx.provide('remote.stickAccessStick', stickStub as never) })
    await vi.waitFor(() => { expect(stickBench.slots.entries('settings.connections.pairs').map(entry => entry.options.id)).toContain('stick-access-stick') })
    expect(stickBench.slots.entries('settings.connections.pairs').map(entry => entry.options.id)).not.toContain('stick-access-devices')
    expect(stickBench.slots.entries('shell.overlay').map(entry => entry.options.id)).not.toContain('stick-access-pending-toast')
    expect(stickBench.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('stick-access-approval-overlay')
    await stickBench.fiber.dispose()
  })

  it('hides the peer approval overlay whenever the stick overlay is present, in either mount order', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const peerStub = {
      list: async () => ({ ok: true, value: { approvals: [] } }),
      answer: async (request: { askId: string }) => ({ ok: true, value: { accepted: true, askId: request.askId } }),
    }
    const stickStub = {
      state: async () => ({ ok: true, value: { hasInvite: false, state: 'disconnected', card: 'enpoi-stick:v1:card', mode: 'allow', runningCommands: 0, pendingApprovals: 0 } }),
      listApprovals: async () => ({ ok: true, value: [] }),
    }
    const stickPresent = (slots: SlotRegistry): boolean | undefined => {
      const entry = slots.entries('shell.overlay').find(item => item.options.id === 'peer-approvals-overlay')
      const face = entry?.inject?.() as never as { hooks?: { stickOverlayPresent?: { getSnapshot: () => boolean } } }
      return face?.hooks?.stickOverlayPresent?.getSnapshot()
    }
    // Peer first, stick later.
    const peerFirst = await bench(call, async (ctx) => { ctx.provide('remote.peerApprovals', peerStub as never) })
    await vi.waitFor(() => { expect(peerFirst.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('peer-approvals-overlay') })
    expect(stickPresent(peerFirst.slots)).toBe(false)
    const disposeStick = peerFirst.ctx.provide('remote.stickAccessStick', stickStub as never)
    await vi.waitFor(() => { expect(peerFirst.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('stick-access-approval-overlay') })
    expect(stickPresent(peerFirst.slots)).toBe(false)
    disposeStick()
    await vi.waitFor(() => { expect(stickPresent(peerFirst.slots)).toBe(false) })
    await peerFirst.fiber.dispose()

    // Stick first, peer later.
    const stickFirst = await bench(call, async (ctx) => { ctx.provide('remote.stickAccessStick', stickStub as never) })
    await vi.waitFor(() => { expect(stickFirst.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('stick-access-approval-overlay') })
    stickFirst.ctx.provide('remote.peerApprovals', peerStub as never)
    await vi.waitFor(() => { expect(stickFirst.slots.entries('shell.overlay').map(entry => entry.options.id)).toContain('peer-approvals-overlay') })
    expect(stickPresent(stickFirst.slots)).toBe(false)
    await stickFirst.fiber.dispose()
  })

  it('loads both USB sections with their own actions when the settings page opens', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : endpoint === 'remoteConnection/pairingRequests' ? { requests: [], pollIntervalMs: 1000 }
          : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const status = vi.fn(async () => ({ ok: true, value: { relayUrl: '', relayActive: false, relayReady: false, stickCount: 0, pendingCount: 0, grantCount: 0 } }))
    const state = vi.fn(async () => ({ ok: true, value: { hasInvite: false, state: 'disconnected', card: 'enpoi-stick:v1:card', mode: 'allow', runningCommands: 0, pendingApprovals: 0 } }))
    const empty = async () => ({ ok: true, value: [] })
    const { slots } = await bench(call, async (ctx) => {
      ctx.provide('remote.stickAccess', { status, listSticks: empty, listPending: empty, listGrants: empty } as never)
      ctx.provide('remote.stickAccessStick', { state, listApprovals: empty } as never)
    })
    await vi.waitFor(() => { expect(slots.entries('settings.connections.pairs')).toHaveLength(3) })
    await vi.waitFor(() => { expect(status).toHaveBeenCalled(); expect(state).toHaveBeenCalled() })
    const before = { status: status.mock.calls.length, state: state.mock.calls.length }
    render(createElement(Fragment, null, slots.renderSlot('root', {})))
    await vi.waitFor(() => {
      expect(status.mock.calls.length).toBeGreaterThan(before.status)
      expect(state.mock.calls.length).toBeGreaterThan(before.state)
    })
  })

  it('shares no property name between the pairs slot and its USB sections', async () => {
    // The slot's own properties replace a section's, so a shared name would
    // silently call the wrong action.
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async () => ({ ok: true, value: {} }))
    const empty = async () => ({ ok: true, value: [] })
    const { slots } = await bench(call, async (ctx) => {
      ctx.provide('remote.stickAccess', { status: empty, listSticks: empty, listPending: empty, listGrants: empty } as never)
      ctx.provide('remote.stickAccessStick', { state: empty, listApprovals: empty } as never)
    })
    await vi.waitFor(() => { expect(slots.entries('settings.connections.pairs')).toHaveLength(3) })
    const namesOf = (face: unknown): string[] => {
      const { hooks, ...rest } = face as { hooks?: object }
      return [...Object.keys(rest), ...Object.keys(hooks ?? {}).map(name => `hooks.${name}`)]
    }
    const faces = slots.entries('settings.connections.pairs').map(entry => ({
      id: entry.options.id, names: namesOf((entry as unknown as { inject: () => unknown }).inject()),
    }))
    const shared = new Set(faces.find(face => face.id === 'connections-devices')!.names)
    expect(shared.size).toBeGreaterThan(5)
    for (const face of faces.filter(entry => entry.id !== 'connections-devices')) {
      expect({ id: face.id, clashes: face.names.filter(name => shared.has(name)) }).toEqual({ id: face.id, clashes: [] })
    }
  })

  it('reads both USB sides again after the page reconnects', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : endpoint === 'remoteConnection/pairingRequests' ? { requests: [], pollIntervalMs: 1000 }
          : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const empty = async () => ({ ok: true, value: [] })
    const listGrants = vi.fn(empty)
    const listApprovals = vi.fn(empty)
    let owner: Context | undefined
    await bench(call, async (ctx) => {
      owner = ctx
      ctx.provide('remote.stickAccess', {
        status: async () => ({ ok: true, value: { relayUrl: '', relayActive: false, relayReady: false, stickCount: 0, pendingCount: 0, grantCount: 0 } }),
        listSticks: empty, listPending: empty, listGrants,
      } as never)
      ctx.provide('remote.stickAccessStick', {
        state: async () => ({ ok: true, value: { hasInvite: false, state: 'disconnected', card: 'enpoi-stick:v1:card', mode: 'allow', runningCommands: 0, pendingApprovals: 0 } }),
        listApprovals,
      } as never)
    })
    await vi.waitFor(() => { expect(listGrants).toHaveBeenCalled(); expect(listApprovals).toHaveBeenCalled() })
    const before = { grants: listGrants.mock.calls.length, approvals: listApprovals.mock.calls.length }
    owner!.emit('connection/reset')
    await vi.waitFor(() => {
      expect(listGrants.mock.calls.length).toBeGreaterThan(before.grants)
      expect(listApprovals.mock.calls.length).toBeGreaterThan(before.approvals)
    })
  })

  it('permits a model for an approved PC through the real settings slot', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : endpoint === 'remoteConnection/pairingRequests' ? { requests: [], pollIntervalMs: 1000 }
          : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const stick = { deviceId: 'stick-1', name: 'Stick One', fingerprint: 'a1b2c3d4e5f6a7b8', addedAt: 1_700_000_000_000 }
    const grant = {
      grantId: 'grant-1', stickId: 'stick-1', stickName: 'Stick One', machineId: 'machine-a', ownerDeviceId: 'owner-1',
      scope: 'access', devices: ['owner-1'], models: [], issuedAt: 1_700_000_000_000, expiresAt: null,
      online: true, targetName: 'usb-stick',
    }
    const permission = {
      id: 'perm-1', grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: 1000, createdAt: 1_700_000_000_000,
    }
    const listPermissions = vi.fn(async () => ({ ok: true, value: [permission] }))
    const listOfferableModels = vi.fn(async () => ({ ok: true, value: [{ provider: 'scripted', model: 'model-a', name: 'Model A' }] }))
    const setPermission = vi.fn(async () => ({ ok: true, value: permission }))
    const removePermission = vi.fn(async () => ({ ok: true, value: true }))
    const { slots } = await bench(call, async (ctx) => {
      ctx.provide('remote.stickAccess', {
        status: async () => ({ ok: true, value: { relayUrl: '', relayActive: false, relayReady: false, stickCount: 1, pendingCount: 0, grantCount: 1 } }),
        listSticks: async () => ({ ok: true, value: [stick] }),
        listPending: async () => ({ ok: true, value: [] }),
        listGrants: async () => ({ ok: true, value: [grant] }),
      } as never)
      // Provided by a sibling plugin, as the gateway does: on the root context
      // every access is allowed and a missing injection would go unnoticed.
      await ctx.plugin({
        apply: (owner: Context) => {
          owner.provide('remote.llmShared', { listPermissions, listOfferableModels, setPermission, removePermission } as never)
        },
      }).await()
    })
    render(createElement(Fragment, null, slots.renderSlot('root', {})))
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(await screen.findByText('model-a')).toBeTruthy()
    expect(listOfferableModels).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: stickZh.modelPermit }))
    await vi.waitFor(() => { expect(listOfferableModels).toHaveBeenCalled() })
    fireEvent.click(await screen.findByRole('button', { name: /Model A/ }))
    fireEvent.change(screen.getByLabelText(stickZh.modelLimitLabel), { target: { value: '1000' } })
    fireEvent.click(screen.getByRole('button', { name: stickZh.modelConfirm }))
    await vi.waitFor(() => {
      expect(setPermission).toHaveBeenCalledWith({
        grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: 1000,
      })
    })
    expect(await screen.findByText(stickZh.modelPermissionSaved)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: stickZh.modelRemoveModel.replace('{model}', 'model-a') }))
    await vi.waitFor(() => { expect(removePermission).toHaveBeenCalledWith('perm-1') })
  })

  it('keeps the QR available while refusing pairing controls without owner access', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint) => ({
      ok: true, value: endpoint === 'remoteConnection/loginUrl' ? 'https://host.example/?token=private'
        : { url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000 },
    }))
    const { ctx, slots, fiber } = await bench(call, undefined, false)
    await ctx.plugin(pairingExtensionPlugin).await()
    render(createElement(Fragment, null, slots.renderSlot('root', {})))
    const sheet = await openQr()
    expect(slots.entries('settings.section')).toHaveLength(1)
    expect(slots.entries('shell.overlay').map(entry => entry.options.id)).toEqual(['remote-connection-copy', 'peer-approvals-overlay'])
    expect(within(sheet).queryByRole('region', { name: zh['pairing.title'] })).toBeNull()
    const options = within(screen.getByRole('region', { name: 'Pairing extension' }))
    expect(options.getByRole('status', { name: 'Approval status' }).textContent).toBe('unavailable')
    expect(options.getByRole('button', { name: 'Approve request' }).hasAttribute('disabled')).toBe(true)
    await act(async () => { await fiber.dispose() })
  })
})

function approvalFace(slots: SlotRegistry): PairingInjected {
  const face = slots.spec('settings.remoteConnection.content')?.inject
  if (face === undefined) throw new Error('Missing connection settings injection')
  return face
}

it('aborts a pending pairing read and decision when the shared plugin unloads', async () => {
  const signals: AbortSignal[] = []
  const call = vi.fn<ConnectionHandle['rpc']['call']>().mockImplementation(async (_channel, endpoint, _args, signal) => {
    if (endpoint === 'remoteConnection/status') return { ok: true, value: {
      url: 'https://host.example/', availability: 'available', loginUrlAllowed: true, ticket: 'none', pollIntervalMs: 1000,
    } }
    if (endpoint === 'remoteConnection/loginUrl') return { ok: true, value: 'https://host.example/?token=private' }
    if (signal === undefined) throw new Error('Missing lifetime signal')
    signals.push(signal)
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
    })
  })
  const { ctx, slots, fiber } = await bench(call)
  const pin = new AbortController()
  onTestFinished(() => { pin.abort() })
  ctx.resources.pin('dsh-resource://device-pairing/requests', pin.signal)
  const face = approvalFace(slots)
  const decision = face.decide('request-one' as PairingRequestId, 'deny')
  await vi.waitFor(() => { expect(signals).toHaveLength(2) })
  await fiber.dispose()
  await decision
  expect(signals.every(signal => signal.aborted)).toBe(true)
  expect(slots.entries('settings.section')).toEqual([])
  expect(slots.entries('shell.overlay')).toEqual([])
  expect(face.hooks.approval.getSnapshot()).toMatchObject({ available: false, busy: false, notice: null })
})
