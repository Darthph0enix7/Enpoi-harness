// @vitest-environment jsdom
/** Owner and stick USB access sections, the pushed-event toast, and stale requests. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  GrantView, PendingRequestView, StickAccessStatusView, StickAccessStickStateView, StickView,
} from '@deepseek-ai/dsh-api-stick-access/types'
import type { ModelPermissionView, OfferableModelView } from '@deepseek-ai/dsh-llm-shared/types'
import { StickAccessController, type LlmSharedApi, type StickAccessApi } from '../src/client/stick-access-controller.ts'
import { StickAccessDevices } from '../src/client/StickAccessDevices.tsx'
import { StickAccessPendingToast } from '../src/client/StickAccessPendingToast.tsx'
import { StickAccessStickController, type StickAccessStickApi } from '../src/client/stick-access-stick-controller.ts'
import { StickAccessStickSection } from '../src/client/StickAccessStickSection.tsx'
import { en, zh } from '../src/client/stick-access-locales.ts'

afterEach(cleanup)

function ok<T>(value: T): Promise<RemoteResult<T>> {
  return Promise.resolve({ ok: true, value })
}

function fail<T>(code: string, message: string): Promise<RemoteResult<T>> {
  return Promise.resolve({ ok: false, error: Object.assign(new Error(message), { isDSHRemoteError: true, code, details: {} }) as never })
}

const status: StickAccessStatusView = {
  relayUrl: 'wss://relay.example', relayActive: true, relayReady: true, stickCount: 1, pendingCount: 1, grantCount: 1,
}
const stick: StickView = { deviceId: 'stick-1', name: 'Stick One', fingerprint: 'a1b2c3d4e5f6a7b8', addedAt: 1_700_000_000_000 }
const pending: PendingRequestView = {
  stickId: 'stick-1', stickName: 'Stick One', pcName: 'Office PC', system: 'Linux 6.8', user: 'adam',
  machineId: null, machineIdError: 'no id', softwareVersion: '1.2.3', code: 'ABCD-EFGH', requestedAt: 1_700_000_000_000, linkId: 'link-a',
}
const grant: GrantView = {
  grantId: 'grant-1', stickId: 'stick-1', stickName: 'Stick One', pcName: 'Approved PC', system: 'windows 11', user: 'sam', machineId: 'machine-a', ownerDeviceId: 'owner-1',
  scope: 'access', devices: ['owner-1'], models: [], issuedAt: 1_700_000_000_000, expiresAt: null,
}

function ownerApi(overrides: Partial<StickAccessApi> = {}): StickAccessApi {
  return {
    status: vi.fn(async () => ok(status)),
    getRelayUrl: vi.fn(async () => ok(status.relayUrl)),
    setRelayUrl: vi.fn(async (url: string) => ok({ ...status, relayUrl: url })),
    listSticks: vi.fn(async () => ok([stick])),
    listPending: vi.fn(async () => ok([pending])),
    listGrants: vi.fn(async () => ok([grant])),
    registerStick: vi.fn(async () => ok({ stick, mode: 'ticket' as const, invite: 'enpoi-stick-invite:v1:invite' })),
    approve: vi.fn(async () => ok(grant)),
    refuse: vi.fn(async () => ok(undefined)),
    revoke: vi.fn(async () => ok(true)),
    block: vi.fn(async () => ok(undefined)),
    ...overrides,
  }
}

function localeFor(ctx: Context): LocaleRuntime {
  const locale = new LocaleRuntime(ctx)
  locale.register('stickAccess', { en, zh })
  locale.setLocale('en')
  return locale
}

const permission: ModelPermissionView = {
  id: 'perm-1', grantId: 'grant-1', provider: 'scripted', model: 'model-a', dailyTokenLimit: 1000, createdAt: 1_700_000_000_000,
}
const offerable: readonly OfferableModelView[] = [
  { provider: 'scripted', model: 'model-a', name: 'Model A' },
  { provider: 'scripted', model: 'model-b', name: 'Model B' },
  { provider: 'other', model: 'model-c', name: 'Model C' },
]

function modelsApi(overrides: Partial<LlmSharedApi> = {}): LlmSharedApi {
  return {
    listPermissions: vi.fn(async () => ok([permission])),
    listOfferableModels: vi.fn(async () => ok(offerable)),
    setPermission: vi.fn(async () => ok(permission)),
    removePermission: vi.fn(async () => ok(true)),
    ...overrides,
  }
}

async function ownerView(api: StickAccessApi = ownerApi(), models?: LlmSharedApi) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = localeFor(ctx)
  const controller = new StickAccessController(api, models === undefined ? undefined : () => models)
  await controller.load()
  const { hooks, ...actions } = controller.inject()
  const props = { ...actions, useStickAccess: bindSnapshotSelector(hooks.stickAccess), t: locale.bind('stickAccess') } as ComponentProps<typeof StickAccessDevices>
  render(<StickAccessDevices {...props} />)
  return { api, models, controller, props, locale }
}

describe('owner USB sticks section', () => {
  it('shows a waiting request with PC facts and sends the displayed linkId', async () => {
    const approve = vi.fn(async () => ok(grant))
    const refuse = vi.fn(async () => ok(undefined))
    await ownerView(ownerApi({ approve, refuse }))
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(screen.getByText(en.reportedByPc)).toBeTruthy()
    expect(screen.getByText('Office PC')).toBeTruthy()
    expect(screen.getByText(/Linux 6.8/)).toBeTruthy()
    expect(screen.getByText(/adam/)).toBeTruthy()
    expect(screen.getByText('ABCD-EFGH')).toBeTruthy()
    expect(screen.getByText(en.machineIdMissing)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.approve }))
    await waitFor(() => { expect(approve).toHaveBeenCalledWith({ stickId: 'stick-1', linkId: 'link-a' }) })
    fireEvent.click(screen.getByRole('button', { name: en.refuse }))
    await waitFor(() => { expect(refuse).toHaveBeenCalledWith({ stickId: 'stick-1', linkId: 'link-a' }) })
  })

  it('shows a replaced request and never retries a stale linkId with another one', async () => {
    const approve = vi.fn(async () => fail<GrantView>('stick-access/stale-request', 'request is no longer current'))
    let current: PendingRequestView[] = [pending]
    const listPending = vi.fn(async () => ok(current))
    const { controller } = await ownerView(ownerApi({ approve, listPending }))
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    const replacement: PendingRequestView = { ...pending, pcName: 'New PC', linkId: 'link-b', code: 'WXYZ-2345' }
    current = [replacement]
    act(() => { controller.consumeEvent({ type: 'request', request: replacement }) })
    await waitFor(() => { expect(screen.getByText('New PC')).toBeTruthy() })
    expect(screen.queryByText('Office PC')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.approve }))
    await waitFor(() => { expect(approve).toHaveBeenCalledWith({ stickId: 'stick-1', linkId: 'link-b' }) })
    await waitFor(() => { expect(screen.getByText(en.staleRequest)).toBeTruthy() })
    expect(approve).toHaveBeenCalledTimes(1)
    expect(listPending.mock.calls.length).toBeGreaterThan(1)
  })

  it('revokes an approved PC and blocks a stick behind a confirmation', async () => {
    const revoke = vi.fn(async () => ok(true))
    const block = vi.fn(async () => ok(undefined))
    await ownerView(ownerApi({ revoke, block }))
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    fireEvent.click(screen.getByRole('button', { name: en.revoke }))
    await waitFor(() => { expect(revoke).toHaveBeenCalledWith('grant-1') })
    fireEvent.click(screen.getByRole('button', { name: en.block }))
    expect(screen.getByText(en.blockConfirm)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.blockConfirmAction }))
    await waitFor(() => { expect(block).toHaveBeenCalledWith('stick-1') })
  })

  it('adds a stick from a card and shows the invite to copy', async () => {
    const write = vi.fn(async () => undefined)
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    onTestFinished(() => {
      if (descriptor === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', descriptor)
    })
    const registerStick = vi.fn(async () => ok({ stick, mode: 'ticket' as const, invite: 'enpoi-stick-invite:v1:invite' }))
    await ownerView(ownerApi({ registerStick }))
    fireEvent.click(await screen.findByRole('button', { name: en.add }))
    const dialog = await screen.findByRole('dialog', { name: en.addTitle })
    fireEvent.change(within(dialog).getByLabelText(en.addCardLabel), { target: { value: 'enpoi-stick:v1:card' } })
    fireEvent.click(within(dialog).getByRole('button', { name: en.addSubmit }))
    await waitFor(() => { expect(registerStick).toHaveBeenCalledWith({ card: 'enpoi-stick:v1:card', mode: 'ticket' }) })
    expect(await within(dialog).findByText('enpoi-stick-invite:v1:invite')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: en.copyInvite }))
    await waitFor(() => { expect(write).toHaveBeenCalledWith('enpoi-stick-invite:v1:invite') })
  })

  it('saves a changed relay address', async () => {
    const setRelayUrl = vi.fn(async (url: string) => ok({ ...status, relayUrl: url }))
    await ownerView(ownerApi({ setRelayUrl }))
    const input = await screen.findByLabelText(en.relayTitle)
    fireEvent.change(input, { target: { value: 'wss://new.example' } })
    fireEvent.click(screen.getByRole('button', { name: en.relaySave }))
    await waitFor(() => { expect(setRelayUrl).toHaveBeenCalledWith('wss://new.example') })
  })
})

describe('owner model permissions', () => {
  it('permits a model with a limit, searches, and removes it', async () => {
    const saved: ModelPermissionView = { ...permission, id: 'perm-2', model: 'model-b', dailyTokenLimit: 2500 }
    const setPermission = vi.fn(async () => ok(saved))
    const removePermission = vi.fn(async () => ok(true))
    const listOfferableModels = vi.fn(async () => ok(offerable))
    const models = modelsApi({ setPermission, removePermission, listOfferableModels })
    await ownerView(ownerApi(), models)
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(screen.getByText('model-a')).toBeTruthy()
    expect(screen.getByText(en.modelDailyLimit.replace('{limit}', '1000'))).toBeTruthy()
    expect(listOfferableModels).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.modelPermit }))
    await waitFor(() => { expect(listOfferableModels).toHaveBeenCalledTimes(1) })
    fireEvent.change(screen.getByLabelText(en.modelSearch), { target: { value: 'Model B' } })
    expect(screen.getByText('Model B')).toBeTruthy()
    expect(screen.queryByText('Model A')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Model B/ }))
    fireEvent.change(screen.getByLabelText(en.modelLimitLabel), { target: { value: '2500' } })
    fireEvent.click(screen.getByRole('button', { name: en.modelConfirm }))
    await waitFor(() => {
      expect(setPermission).toHaveBeenCalledWith({
        grantId: 'grant-1', provider: 'scripted', model: 'model-b', dailyTokenLimit: 2500,
      })
    })
    expect(await screen.findByText('model-b')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.modelRemoveModel.replace('{model}', 'model-a') }))
    await waitFor(() => { expect(removePermission).toHaveBeenCalledWith('perm-1') })
    await waitFor(() => { expect(screen.queryByText('model-a')).toBeNull() })
  })

  it('updates the list when a pushed event arrives', async () => {
    let current: readonly ModelPermissionView[] = [permission]
    const listPermissions = vi.fn(async () => ok(current))
    const models = modelsApi({ listPermissions })
    const { controller } = await ownerView(ownerApi(), models)
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(screen.getByText('model-a')).toBeTruthy()
    current = [{ ...permission, id: 'perm-2', model: 'model-b' }]
    act(() => { controller.consumeModelEvent({ type: 'permissions-changed' }) })
    await waitFor(() => { expect(screen.getByText('model-b')).toBeTruthy() })
    expect(screen.queryByText('model-a')).toBeNull()
    expect(listPermissions.mock.calls.length).toBeGreaterThan(1)
  })

  it('shows a damaged permission file message while the rest of the section works', async () => {
    const revoke = vi.fn(async () => ok(true))
    const models = modelsApi({ listPermissions: vi.fn(async () => fail<readonly ModelPermissionView[]>('llm-shared/permissions-damaged', 'damaged')) })
    await ownerView(ownerApi({ revoke }), models)
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(await screen.findByText(en.modelPermissionsDamaged)).toBeTruthy()
    expect(screen.getByText('Approved PC')).toBeTruthy()
    expect(screen.getByText(/machine-a/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.modelPermit })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.revoke }))
    await waitFor(() => { expect(revoke).toHaveBeenCalledWith('grant-1') })
  })

  it('keeps the section working when the Host has no shared model service', async () => {
    await ownerView(ownerApi())
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(screen.getByText('Approved PC')).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.modelPermit })).toBeNull()
    expect(screen.queryByText(en.modelPermissionsEmpty)).toBeNull()
  })

  it('treats an unavailable shared model namespace as absent', async () => {
    const models = modelsApi({ listPermissions: vi.fn(async () => fail<readonly ModelPermissionView[]>('gateway/service-unavailable', 'not here')) })
    await ownerView(ownerApi(), models)
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(screen.getByText('Approved PC')).toBeTruthy()
    expect(screen.queryByRole('button', { name: en.modelPermit })).toBeNull()
    expect(screen.queryByText(en.modelPermissionsDamaged)).toBeNull()
  })
})

describe('a Host without the service', () => {
  it('shows neither section', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const t = localeFor(ctx).bind('stickAccess')
    const owner = new StickAccessController(ownerApi({ status: () => fail('gateway/service-unavailable', 'not here') }))
    const stick = new StickAccessStickController({ state: () => fail('gateway/service-unavailable', 'not here') } as never)
    await Promise.all([owner.load(), stick.load()])
    const { hooks: ownerHooks, ...ownerActions } = owner.inject()
    const { hooks: stickHooks, ...stickActions } = stick.inject()
    const { container } = render(<>
      <StickAccessDevices {...ownerActions} t={t} useStickAccess={bindSnapshotSelector(ownerHooks.stickAccess)} />
      <StickAccessStickSection {...stickActions} t={t} useStickAccessStick={bindSnapshotSelector(stickHooks.stickAccessStick)} />
    </>)
    expect(container.innerHTML).toBe('')
  })
})

describe('owner pending toast', () => {
  it('shows a pushed request without polling and sends the displayed linkId', async () => {
    const approve = vi.fn(async () => ok(grant))
    const listPending = vi.fn(async () => ok([pending]))
    const api = ownerApi({ approve, listPending })
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new StickAccessController(api)
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = { ...actions, useStickAccess: bindSnapshotSelector(hooks.stickAccess), t: locale.bind('stickAccess') } as ComponentProps<typeof StickAccessPendingToast>
    render(<StickAccessPendingToast {...props} />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Stick One')
    expect(alert.textContent).toContain('Office PC')
    for (const fact of [pending.system, pending.user, pending.code]) expect(alert.textContent).toContain(fact)
    const calls = listPending.mock.calls.length
    await new Promise<void>((resolve) => { setTimeout(resolve, 100) })
    expect(listPending.mock.calls.length).toBe(calls)
    fireEvent.click(within(alert).getByRole('button', { name: en.toastApprove }))
    await waitFor(() => { expect(approve).toHaveBeenCalledWith({ stickId: 'stick-1', linkId: 'link-a' }) })
  })
})

describe('stick USB section', () => {
  function stickApi(overrides: Partial<StickAccessStickApi> = {}): StickAccessStickApi {
    const view: StickAccessStickStateView = {
      hasInvite: true, state: 'waiting', code: 'ABCD-EFGH', card: 'enpoi-stick:v1:card', ownerName: 'Owner', relayUrl: 'wss://relay.example',
    }
    const disconnected: StickAccessStickStateView = { ...view, hasInvite: false, state: 'disconnected' }
    return {
      card: vi.fn(async () => ok(view.card)),
      state: vi.fn(async () => ok(view)),
      importInvite: vi.fn(async () => ok(view)),
      askAgain: vi.fn(async () => ok(view)),
      disconnect: vi.fn(async () => ok(disconnected)),
      ...overrides,
    }
  }

  it('shows the card, invite field, state, code, ask again, and disconnect', async () => {
    const waitingView: StickAccessStickStateView = { hasInvite: true, state: 'waiting', code: 'ABCD-EFGH', card: 'enpoi-stick:v1:card' }
    const disconnectedView: StickAccessStickStateView = { hasInvite: false, state: 'disconnected', card: 'enpoi-stick:v1:card' }
    const importInvite = vi.fn(async () => ok(waitingView))
    const askAgain = vi.fn(async () => ok(waitingView))
    const disconnect = vi.fn(async () => ok(disconnectedView))
    const state = vi.fn(async () => ok(waitingView))
    const api = stickApi({ state, importInvite, askAgain, disconnect })
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new StickAccessStickController(api)
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = { ...actions, useStickAccessStick: bindSnapshotSelector(hooks.stickAccessStick), t: locale.bind('stickAccess') } as ComponentProps<typeof StickAccessStickSection>
    render(<StickAccessStickSection {...props} />)
    expect(await screen.findByText('enpoi-stick:v1:card')).toBeTruthy()
    expect(screen.getByText(en.stateWaiting)).toBeTruthy()
    expect(screen.getByText('ABCD-EFGH')).toBeTruthy()
    fireEvent.change(screen.getByLabelText(en.stickInvite), { target: { value: 'enpoi-stick-invite:v1:new' } })
    fireEvent.click(screen.getByRole('button', { name: en.stickImport }))
    await waitFor(() => { expect(importInvite).toHaveBeenCalledWith('enpoi-stick-invite:v1:new') })
    // An open request is not asked twice; the button returns once the owner refused.
    expect(screen.getByRole('button', { name: en.stickAskAgain }).hasAttribute('disabled')).toBe(true)
    state.mockImplementation(async () => await ok<StickAccessStickStateView>({ ...waitingView, state: 'refused' }))
    await act(async () => { await controller.load() })
    fireEvent.click(screen.getByRole('button', { name: en.stickAskAgain }))
    await waitFor(() => { expect(askAgain).toHaveBeenCalled() })
    fireEvent.click(screen.getByRole('button', { name: en.stickDisconnect }))
    await waitFor(() => { expect(disconnect).toHaveBeenCalled() })
  })
})
