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
  GrantView, PendingExecApprovalView, PendingRequestView, StickAccessStatusView, StickAccessStickStateView,
  StickApprovalAnswerView, StickView,
} from '@deepseek-ai/dsh-api-stick-access/types'
import type { ModelPermissionView, OfferableModelView } from '@deepseek-ai/dsh-llm-shared/types'
import { StickAccessController, type LlmSharedApi, type StickAccessApi } from '../src/client/stick-access-controller.ts'
import { StickAccessDevices } from '../src/client/StickAccessDevices.tsx'
import { StickAccessPendingToast } from '../src/client/StickAccessPendingToast.tsx'
import { StickAccessStickController, type StickAccessStickApi } from '../src/client/stick-access-stick-controller.ts'
import { StickAccessStickSection } from '../src/client/StickAccessStickSection.tsx'
import { StickFinishAction } from '../src/client/StickFinishAction.tsx'
import { StickAccessApprovalOverlay } from '../src/client/StickAccessApprovalOverlay.tsx'
import { en, zh } from '../src/client/stick-access-locales.ts'

afterEach(cleanup)

function ok<T>(value: T): Promise<RemoteResult<T>> {
  return Promise.resolve({ ok: true, value })
}

function fail<T>(code: string, message: string): Promise<RemoteResult<T>> {
  return Promise.resolve({ ok: false, error: Object.assign(new Error(message), { isDSHRemoteError: true, code, details: {} }) as never })
}

const status: StickAccessStatusView = {
  relayUrl: 'wss://relay.example', relayActive: true, relayReady: true, stickCount: 1, pendingCount: 1, grantCount: 1, enrolmentCount: 0,
}
const stick: StickView = { deviceId: 'stick-1', name: 'Stick One', fingerprint: 'a1b2c3d4e5f6a7b8', addedAt: 1_700_000_000_000 }
const pending: PendingRequestView = {
  stickId: 'stick-1', stickName: 'Stick One', pcName: 'Office PC', system: 'Linux 6.8', user: 'adam',
  machineId: null, machineIdError: 'no id', softwareVersion: '1.2.3', code: 'ABCD-EFGH', requestedAt: 1_700_000_000_000, linkId: 'link-a',
}
const grant: GrantView = {
  grantId: 'grant-1', stickId: 'stick-1', stickName: 'Stick One', pcName: 'Approved PC', system: 'windows 11', user: 'sam', machineId: 'machine-a', ownerDeviceId: 'owner-1',
  scope: 'access', devices: ['owner-1'], models: [], issuedAt: 1_700_000_000_000, expiresAt: null,
  online: true, targetName: 'usb-stick',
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

  it('shows whether the approved PC is connected and its copyable task target', async () => {
    const { controller } = await ownerView(ownerApi())
    fireEvent.click(await screen.findByRole('button', { name: /Stick One/ }))
    expect(screen.getByText(en.grantOnline)).toBeTruthy()
    expect(screen.getByText('usb-stick')).toBeTruthy()
    expect(screen.getByText(en.grantUseHint.replace('{name}', 'usb-stick'))).toBeTruthy()
    expect(screen.getByRole('button', { name: en.grantCopyTarget })).toBeTruthy()
    act(() => { controller.consumeEvent({ type: 'target-state', stickId: 'stick-1', online: false, targetName: 'usb-stick' }) })
    await waitFor(() => { expect(screen.getByText(en.grantOffline)).toBeTruthy() })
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
      <StickAccessApprovalOverlay {...stickActions} t={t} useStickAccessStick={bindSnapshotSelector(stickHooks.stickAccessStick)} />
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
      mode: 'allow', runningCommands: 0, pendingApprovals: 0,
    }
    const disconnected: StickAccessStickStateView = { ...view, hasInvite: false, state: 'disconnected' }
    return {
      card: vi.fn(async () => ok(view.card)),
      state: vi.fn(async () => ok(view)),
      importInvite: vi.fn(async () => ok(view)),
      askAgain: vi.fn(async () => ok(view)),
      disconnect: vi.fn(async () => ok(disconnected)),
      setMode: vi.fn(async (mode: 'allow' | 'ask' | 'off') => ok({ ...view, mode })),
      stop: vi.fn(async () => ok(disconnected)),
      listApprovals: vi.fn(async () => ok([])),
      answerApproval: vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId })),
      ...overrides,
    }
  }

  it('shows the card, invite field, state, code, ask again, and disconnect', async () => {
    const waitingView: StickAccessStickStateView = {
      hasInvite: true, state: 'waiting', code: 'ABCD-EFGH', card: 'enpoi-stick:v1:card',
      mode: 'allow', runningCommands: 0, pendingApprovals: 0,
    }
    const disconnectedView: StickAccessStickStateView = {
      hasInvite: false, state: 'disconnected', card: 'enpoi-stick:v1:card',
      mode: 'allow', runningCommands: 0, pendingApprovals: 0,
    }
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
    expect(await screen.findByText(en.stateWaiting)).toBeTruthy()
    expect(screen.getByText('ABCD-EFGH')).toBeTruthy()
    expect(screen.queryByText('enpoi-stick:v1:card')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.stickAdvanced }))
    expect(screen.getByText('enpoi-stick:v1:card')).toBeTruthy()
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

  it('shows enrolment progress, relay state, and the last error', async () => {
    const view: StickAccessStickStateView = {
      hasInvite: false, hasEnrolment: true, state: 'disconnected', card: 'enpoi-stick:v1:card',
      enrolment: 'pending', relayState: 'reconnecting', lastError: 'relay unreachable',
      ownerName: 'Owner', relayUrl: 'wss://relay.example',
      mode: 'allow', runningCommands: 0, pendingApprovals: 0,
    }
    const api = stickApi({ state: vi.fn(async () => ok(view)) })
    await stickSectionView(api)
    expect(await screen.findByText(`${en.stickEnrolment}: ${en.stickEnrolmentPending}`)).toBeTruthy()
    expect(screen.getByText(`${en.stickRelayState}: ${en.stickRelayReconnecting}`)).toBeTruthy()
    expect(screen.getByText(en.stickLastError.replace('{error}', 'relay unreachable'))).toBeTruthy()
    expect(screen.queryByText(en.stickNoInvite)).toBeNull()
  })

  it('shows a state read failure when the Host cannot be reached', async () => {
    const api = stickApi({ state: vi.fn(async () => fail<StickAccessStickStateView>('gateway/transport', 'host down')) })
    await stickSectionView(api)
    expect(await screen.findByText(en.stickLoadError.replace('{error}', 'host down'))).toBeTruthy()
  })

  function stickView(overrides: Partial<StickAccessStickStateView> = {}): StickAccessStickStateView {
    return {
      hasInvite: true, state: 'approved', card: 'enpoi-stick:v1:card', ownerName: 'Owner', relayUrl: 'wss://relay.example',
      connectedDevice: 'Owner PC', mode: 'allow', runningCommands: 0, pendingApprovals: 0,
      ...overrides,
    }
  }

  async function stickSectionView(api: StickAccessStickApi) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new StickAccessStickController(api)
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = { ...actions, useStickAccessStick: bindSnapshotSelector(hooks.stickAccessStick), t: locale.bind('stickAccess') } as ComponentProps<typeof StickAccessStickSection>
    render(<StickAccessStickSection {...props} />)
    return { api, controller, props, locale }
  }

  async function stickOverlayView(api: StickAccessStickApi) {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new StickAccessStickController(api)
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = { ...actions, useStickAccessStick: bindSnapshotSelector(hooks.stickAccessStick), t: locale.bind('stickAccess') } as ComponentProps<typeof StickAccessApprovalOverlay>
    render(<StickAccessApprovalOverlay {...props} />)
    return { api, controller, props, locale }
  }

  it('changes the remote-use mode and shows a failure notice', async () => {
    const setMode = vi.fn(async (mode: 'allow' | 'ask' | 'off') => ok(stickView({ mode })))
    const api = stickApi({ state: vi.fn(async () => ok(stickView({ mode: 'allow' }))), setMode })
    await stickSectionView(api)
    expect(await screen.findByText(en.stickConnectedDevice.replace('{name}', 'Owner PC'))).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: en.stickModeAsk }))
    await waitFor(() => { expect(setMode).toHaveBeenCalledWith('ask') })
    expect(screen.getByRole('tab', { name: en.stickModeAsk }).getAttribute('aria-selected')).toBe('true')
    setMode.mockImplementationOnce(async () => fail('stick-access/failed', 'boom'))
    fireEvent.click(screen.getByRole('tab', { name: en.stickModeOff }))
    await waitFor(() => { expect(screen.getByText(en.stickModeFailed.replace('{error}', 'boom'))).toBeTruthy() })
  })

  it('stops remote use and asks again', async () => {
    const stop = vi.fn(async () => ok(stickView({ state: 'disconnected' })))
    const askAgain = vi.fn(async () => ok(stickView({ state: 'waiting' })))
    const api = stickApi({ state: vi.fn(async () => ok(stickView())), stop, askAgain })
    await stickSectionView(api)
    fireEvent.click(await screen.findByRole('button', { name: en.stickStop }))
    await waitFor(() => { expect(stop).toHaveBeenCalled() })
    expect(screen.getByRole('button', { name: en.stickAskAgain }).hasAttribute('disabled')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: en.stickAskAgain }))
    await waitFor(() => { expect(askAgain).toHaveBeenCalled() })
  })

  const requestUrl = (input: RequestInfo | URL): string =>
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const requestBody = (init?: RequestInit): string =>
    typeof init?.body === 'string' ? init.body : '{}'

  it('finishes the stick from the page, confirming when the host reports busy, and clears browser data after acceptance', async () => {
    const order: string[] = []
    localStorage.setItem('draft', 'secret')
    let finishCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input)
      if (url.includes('/__enpoi-stick-status')) {
        order.push('status')
        throw new TypeError('connection refused')
      }
      if (url.includes('/__dsh/clear-site-data')) {
        order.push('clear')
        return new Response('ok')
      }
      order.push('finish')
      finishCalls += 1
      const body = JSON.parse(requestBody(init)) as { confirmed?: boolean }
      if (body.confirmed !== true) {
        return new Response(JSON.stringify({ ok: false, busy: true, reason: 'agent' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, saved: true, message: 'The stick is finishing.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const api = stickApi({ state: vi.fn(async () => ok(stickView({ runningCommands: 1 }))) })
    await stickSectionView(api)
    fireEvent.click(await screen.findByRole('button', { name: en.stickFinish }))
    await waitFor(() => { expect(screen.getByText(en.stickFinishConfirm)).toBeTruthy() })
    expect(finishCalls).toBe(1)
    expect(localStorage.getItem('draft')).toBe('secret')
    fireEvent.click(screen.getByRole('button', { name: en.stickFinishConfirmAction }))
    await waitFor(() => { expect(finishCalls).toBe(2) })
    expect(await screen.findByText(en.stickFinishDone)).toBeTruthy()
    expect(order).toEqual(['finish', 'finish', 'clear', 'status'])
    expect(localStorage.length).toBe(0)
  })

  it('keeps the program usable when saving fails and offers retry or end anyway', async () => {
    const bodies: Array<{ force?: boolean }> = []
    let clearCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input)
      if (url.includes('/__enpoi-stick-status')) throw new TypeError('connection refused')
      if (url.includes('/__dsh/clear-site-data')) { clearCalls += 1; return new Response('ok') }
      const body = JSON.parse(requestBody(init)) as { force?: boolean }
      bodies.push(body)
      if (body.force !== true) {
        return new Response(JSON.stringify({ ok: false, error: 'saving failed', detail: 'disk full', retry: true, stopped: ['commands', 'remote'] }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, saved: false, message: 'The stick is finishing. Some chats could not be saved.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const api = stickApi({ state: vi.fn(async () => ok(stickView())) })
    await stickSectionView(api)
    fireEvent.click(await screen.findByRole('button', { name: en.stickFinish }))
    expect(await screen.findByText(en.stickFinishFailed.replace('{error}', 'disk full'))).toBeTruthy()
    expect(screen.getByText(en.stickFinishStopped.replace('{items}', `${en.stickStoppedCommands}, ${en.stickStoppedRemote}`))).toBeTruthy()
    expect(clearCalls).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: en.stickFinishEndAnyway }))
    await waitFor(() => { expect(bodies.some(body => body.force === true)).toBe(true) })
    expect(await screen.findByText(en.stickFinishDoneUnsaved)).toBeTruthy()
    expect(clearCalls).toBe(1)
  })

  it('treats a 401 status answer as the server still running', async () => {
    let statusCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrl(input)
      if (url.includes('/__dsh/clear-site-data')) return new Response('ok')
      if (url.includes('/__enpoi-stick-status')) {
        statusCalls += 1
        if (statusCalls <= 2) return new Response('', { status: 401 })
        throw new TypeError('connection refused')
      }
      return new Response(JSON.stringify({ ok: true, saved: true, message: 'The stick is finishing.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const api = stickApi({ state: vi.fn(async () => ok(stickView())) })
    const { controller } = await stickSectionView(api)
    fireEvent.click(await screen.findByRole('button', { name: en.stickFinish }))
    await waitFor(() => { expect(statusCalls).toBeGreaterThanOrEqual(1) })
    expect(controller.store.getSnapshot().finished).toBe(false)
    await waitFor(() => { expect(controller.store.getSnapshot().finished).toBe(true) }, { timeout: 3000 })
    expect(statusCalls).toBe(3)
  })

  it('does not say finished when the server is still alive after the wait limit', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = requestUrl(input)
      if (url.includes('/__dsh/clear-site-data')) return new Response('ok')
      if (url.includes('/__enpoi-stick-status')) {
        return new Response(JSON.stringify({ finishing: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, saved: true, message: 'The stick is finishing.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const api = stickApi({ state: vi.fn(async () => ok(stickView())) })
    const { controller } = await stickSectionView(api)
    fireEvent.click(screen.getByRole('button', { name: en.stickFinish }))
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(10_500)
    expect(controller.store.getSnapshot().finished).toBe(false)
    expect(controller.store.getSnapshot().finishPending).toBe(true)
    expect(screen.getByText(en.stickFinishStillRunning)).toBeTruthy()
  })

  it('shows a failed save and the end-anyway choice on the main page finish action', async () => {
    const bodies: Array<{ confirmed?: boolean; force?: boolean }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input)
      if (url.includes('/__enpoi-stick-status')) throw new TypeError('connection refused')
      if (url.includes('/__dsh/clear-site-data')) return new Response('ok')
      const body = JSON.parse(requestBody(init)) as { confirmed?: boolean; force?: boolean }
      bodies.push(body)
      return body.force === true
        ? new Response(JSON.stringify({ ok: true, saved: false }), { status: 200 })
        : new Response(JSON.stringify({ ok: false, detail: 'disk full', stopped: ['commands'] }), { status: 500 })
    }))
    onTestFinished(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(globalThis, '__enpoiStickFinish') })
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new StickAccessStickController(stickApi({ state: vi.fn(async () => ok(stickView())) }))
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = {
      ...actions, wide: true,
      useStickAccessStick: bindSnapshotSelector(hooks.stickAccessStick),
      t: locale.bind('stickAccess'),
    } as unknown as ComponentProps<typeof StickFinishAction>
    render(<StickFinishAction {...props} />)
    fireEvent.click(screen.getByRole('button', { name: en.stickFinish }))
    expect(await screen.findByText(en.stickFinishFailed.replace('{error}', 'disk full'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.stickFinishEndAnyway }))
    await waitFor(() => { expect(controller.store.getSnapshot().finished).toBe(true) })
    expect(bodies.at(-1)).toEqual({ confirmed: true, force: true })
    expect((globalThis as { __enpoiStickFinish?: unknown }).__enpoiStickFinish).toEqual({ saved: false })
  })

  it('shows the busy question on the main page finish action and confirms it', async () => {
    let finishCalls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input)
      if (url.includes('/__enpoi-stick-status')) throw new TypeError('connection refused')
      if (url.includes('/__dsh/clear-site-data')) return new Response('ok')
      finishCalls += 1
      const body = JSON.parse(requestBody(init)) as { confirmed?: boolean }
      if (body.confirmed !== true) {
        return new Response(JSON.stringify({ ok: false, busy: true, reason: 'agent' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true, saved: true, message: 'The stick is finishing.' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const api = stickApi({ state: vi.fn(async () => ok(stickView({ runningCommands: 1 }))) })
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const locale = localeFor(ctx)
    const controller = new StickAccessStickController(api)
    await controller.load()
    const { hooks, ...actions } = controller.inject()
    const props = {
      ...actions, wide: true,
      useStickAccessStick: bindSnapshotSelector(hooks.stickAccessStick),
      t: locale.bind('stickAccess'),
    } as unknown as ComponentProps<typeof StickFinishAction>
    render(<StickFinishAction {...props} />)
    fireEvent.click(screen.getByRole('button', { name: en.stickFinish }))
    expect(await screen.findByRole('alertdialog', { name: en.stickFinishConfirm })).toBeTruthy()
    expect(finishCalls).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: en.stickFinishConfirmAction }))
    await waitFor(() => { expect(finishCalls).toBe(2) })
    await waitFor(() => { expect(controller.store.getSnapshot().finished).toBe(true) })
  })

  it('shows the connected device, running commands, off note, and modeNotSaved notice', async () => {
    const api = stickApi({
      state: vi.fn(async () => ok(stickView({ connectedDevice: 'Owner PC', mode: 'off', runningCommands: 3, modeNotSaved: true }))),
    })
    await stickSectionView(api)
    expect(await screen.findByText(en.stickConnectedDevice.replace('{name}', 'Owner PC'))).toBeTruthy()
    expect(screen.getByText(en.stickRunningCommands.replace('{count}', '3'))).toBeTruthy()
    expect(screen.getByText(en.stickModeOffNote)).toBeTruthy()
    expect(screen.getByText(en.stickModeNotSaved)).toBeTruthy()
    expect(screen.getByText(en.stickStopNote)).toBeTruthy()
  })

  it('shows a pending approval completely with line breaks and markup-like text', async () => {
    const command = 'echo "<img onerror=alert(1)>"\n  second line\nthird line'
    const approval: PendingExecApprovalView = {
      askId: 'ask-1', kind: 'exec', caller: 'Owner PC', command, cwd: '/home/adam', reason: 'peer.exec.run', since: 1,
    }
    const api = stickApi({
      state: vi.fn(async () => ok(stickView())),
      listApprovals: vi.fn(async () => ok([approval])),
    })
    await stickOverlayView(api)
    const card = await screen.findByRole('article', { name: 'Command: Owner PC' })
    expect(within(card).getByText(en.stickApprovalFrom.replace('{caller}', 'Owner PC'))).toBeTruthy()
    const pre = within(card).getByLabelText(en.stickApprovalCommand)
    expect(pre.textContent).toBe(command)
    expect(pre.querySelector('img')).toBeNull()
    expect(pre.innerHTML).toContain('&lt;img')
    expect(within(card).getByText('/home/adam')).toBeTruthy()
    expect(within(card).getByText('peer.exec.run')).toBeTruthy()
    expect(within(card).getByText(en.stickApprovalLines.replace('{lines}', '3'))).toBeTruthy()
    const allow = within(card).getByRole('button', { name: en.stickApprovalAllowOnce })
    expect(allow.hasAttribute('autofocus')).toBe(false)
    expect(document.activeElement).not.toBe(allow)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('first answer wins and accepted false removes the request with a brief notice', async () => {
    const approval: PendingExecApprovalView = {
      askId: 'ask-1', kind: 'exec', caller: 'Owner PC', command: 'printf hi', cwd: '/', reason: 'run', since: 1,
    }
    const deferred = Promise.withResolvers<RemoteResult<StickApprovalAnswerView>>()
    const answerApproval = vi.fn(() => deferred.promise)
    const api = stickApi({
      state: vi.fn(async () => ok(stickView())),
      listApprovals: vi.fn(async () => ok([approval])),
      answerApproval,
    })
    await stickOverlayView(api)
    const allow = await screen.findByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    fireEvent.click(allow)
    fireEvent.click(allow)
    expect(answerApproval).toHaveBeenCalledTimes(1)
    expect(answerApproval).toHaveBeenCalledWith({ askId: 'ask-1', outcome: 'allowed-once' })
    deferred.resolve(ok({ accepted: false, askId: 'ask-1' }))
    await waitFor(() => { expect(screen.queryByRole('article')).toBeNull() })
    expect(await screen.findByText(en.stickApprovalAlreadySettled)).toBeTruthy()
  })

  it('answers the displayed request when a second one arrives', async () => {
    const first: PendingExecApprovalView = {
      askId: 'ask-1', kind: 'exec', caller: 'Owner PC', command: 'first command', cwd: '/', reason: 'run', since: 1,
    }
    const second: PendingExecApprovalView = {
      askId: 'ask-2', kind: 'write', caller: 'Owner PC', path: '/tmp/second', cwd: '/', reason: 'write', since: 2,
    }
    const third: PendingExecApprovalView = {
      askId: 'ask-3', kind: 'exec', caller: 'Owner PC', command: 'third command', cwd: '/', reason: 'run', since: 3,
    }
    const answerApproval = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const api = stickApi({
      state: vi.fn(async () => ok(stickView())),
      listApprovals: vi.fn(async () => ok([first, second])),
      answerApproval,
    })
    const { controller } = await stickOverlayView(api)
    const firstCard = (await screen.findByText('first command')).closest('article')
    expect(firstCard).not.toBeNull()
    act(() => { controller.consumeApprovals([first, second, third]) })
    await waitFor(() => { expect(screen.getByText('third command')).toBeTruthy() })
    const cards = screen.getAllByRole('article')
    expect(cards.map(card => card.textContent)).toEqual([
      expect.stringContaining('first command'),
      expect.stringContaining('/tmp/second'),
      expect.stringContaining('third command'),
    ])
    const allow = within(cards[0]!).getByRole('button', { name: en.stickApprovalAllowOnce })
    await waitFor(() => { expect(allow.hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    fireEvent.click(allow)
    await waitFor(() => { expect(answerApproval).toHaveBeenCalledWith({ askId: 'ask-1', outcome: 'allowed-once' }) })
  })

  it('blocks Allow, but not Refuse, right after the list moved', async () => {
    const asks = ['ask-1', 'ask-2'].map((askId, index): PendingExecApprovalView => ({
      askId, kind: 'exec', caller: 'Owner PC', command: `command ${askId}`, cwd: '/', reason: 'run', since: index,
    }))
    const answerApproval = vi.fn(async (request: { askId: string }) => ok({ accepted: true, askId: request.askId }))
    const api = stickApi({
      state: vi.fn(async () => ok(stickView())), listApprovals: vi.fn(async () => ok(asks)), answerApproval,
    })
    const { controller } = await stickOverlayView(api)
    await screen.findByText('command ask-2')
    const allowOf = () => screen.getAllByRole('button', { name: en.stickApprovalAllowOnce }).at(-1)!
    await waitFor(() => { expect(allowOf().hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
    act(() => { controller.consumeApprovals([asks[1]!]) })
    fireEvent.click(allowOf())
    expect(answerApproval).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: en.stickApprovalRefuse }).hasAttribute('disabled')).toBe(false)
    await waitFor(() => { expect(allowOf().hasAttribute('disabled')).toBe(false) }, { timeout: 2000 })
  })

  it('keeps a pushed list when an older read finishes later', async () => {
    const approval: PendingExecApprovalView = {
      askId: 'ask-1', kind: 'exec', caller: 'Owner PC', command: 'printf hi', cwd: '/', reason: 'run', since: 1,
    }
    const slow = Promise.withResolvers<RemoteResult<readonly PendingExecApprovalView[]>>()
    const controller = new StickAccessStickController(stickApi({ listApprovals: vi.fn(() => slow.promise) }))
    const reading = controller.loadApprovals()
    controller.consumeApprovals([approval])
    slow.resolve(ok([]))
    await reading
    expect(controller.store.getSnapshot().approvals).toEqual([approval])
  })

  it('removes a withdrawn request', async () => {
    const approval: PendingExecApprovalView = {
      askId: 'ask-1', kind: 'exec', caller: 'Owner PC', command: 'printf hi', cwd: '/', reason: 'run', since: 1,
    }
    const api = stickApi({
      state: vi.fn(async () => ok(stickView())),
      listApprovals: vi.fn(async () => ok([approval])),
    })
    const { controller } = await stickOverlayView(api)
    expect(await screen.findByRole('article')).toBeTruthy()
    act(() => { controller.consumeApprovals([]) })
    await waitFor(() => { expect(screen.queryByRole('article')).toBeNull() })
  })

  it('loads approvals on start and after a reconnect without polling', async () => {
    const approval: PendingExecApprovalView = {
      askId: 'ask-1', kind: 'exec', caller: 'Owner PC', command: 'printf hi', cwd: '/', reason: 'run', since: 1,
    }
    let current: readonly PendingExecApprovalView[] = []
    const listApprovals = vi.fn(async () => ok(current))
    const state = vi.fn(async () => ok(stickView({ state: 'disconnected' })))
    const api = stickApi({ state, listApprovals })
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const controller = new StickAccessStickController(api)
    await controller.load()
    expect(listApprovals).toHaveBeenCalledTimes(1)
    await controller.load()
    expect(listApprovals).toHaveBeenCalledTimes(1)
    current = [approval]
    state.mockImplementation(async () => ok(stickView({ state: 'approved', connectedDevice: 'Owner PC' })))
    await controller.load()
    expect(listApprovals).toHaveBeenCalledTimes(2)
    expect(controller.store.getSnapshot().approvals).toEqual([approval])
  })
})
