// @vitest-environment jsdom
/** The Devices card: collapsible per-device rows owning their own sync, the pair dialog, and the QR preview layering. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ConnectionsSyncCategory, ConnectionsSyncConflict, ConnectionsSyncMode, ConnectionsSyncPair, ConnectionsTailnetDevice,
} from '@deepseek-ai/dsh-connections-contract'
import { ConnectionsDevices } from '../src/client/ConnectionsDevices.tsx'
import type { ConnectionsPair, ConnectionsPairsState } from '../src/client/connections-controller.ts'
import type { ConnectionsSyncState } from '../src/client/sync-controller.ts'
import type { AdminDashboard, PeerAdminFace } from '../src/client/peer-admin.ts'
import { en, zh } from '../src/client/connections-locales.ts'

afterEach(cleanup)

const CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]

function matrix<V>(value: V, overrides: Partial<Record<ConnectionsSyncCategory, V>> = {}): Record<ConnectionsSyncCategory, V> {
  return Object.fromEntries(CATEGORIES.map(category => [category, overrides[category] ?? value])) as Record<ConnectionsSyncCategory, V>
}

function device(overrides: Partial<ConnectionsPair> = {}): ConnectionsPair {
  return {
    deviceId: 'mainpc', name: 'mainpc', alias: 'mainpc', fingerprint: 'a1b2c3d4e5f6a7b8',
    endpoints: [{ url: 'https://mainpc.tail.ts.net', kind: 'tailnet-dns' } as never],
    lastSeen: Date.now() - 30_000, online: true, createdAt: 1, ...overrides,
  }
}

function syncPair(overrides: Partial<ConnectionsSyncPair> = {}): ConnectionsSyncPair {
  return {
    deviceId: 'mainpc', name: 'mainpc',
    modes: matrix<ConnectionsSyncMode>('off', { skills: 'both' }),
    peerModes: matrix<ConnectionsSyncMode>('off', { skills: 'both' }),
    effective: matrix('off' as never, { skills: 'both' as never }),
    withKeys: false, withGrants: false, autoApplyDeletions: false, askOnSimultaneousEdits: false, pins: [], conflicts: 0, pending: 0,
    lastSyncAt: Date.now() - 120_000, ...overrides,
  }
}

interface SetupOptions {
  pairs?: ConnectionsPair[]
  sync?: ConnectionsSyncPair[]
  conflicts?: ConnectionsSyncConflict[]
  remoteEnabled?: boolean
  pairsState?: Partial<ConnectionsPairsState>
  peerAdmin?: PeerAdminFace
  discovered?: ConnectionsTailnetDevice[]
  discoverAvailable?: boolean
}

function setup(opts: SetupOptions = {}) {
  const pairs = createSnapshotStore<ConnectionsPairsState>({
    phase: 'ready', deviceId: 'server', deviceName: 'server', fingerprint: '00', endpoints: [],
    pairs: opts.pairs ?? [device()], pending: [], invite: null, inviteExpiresAt: null, notice: null,
    busy: false, pageVisible: false, joining: null, execModeBusy: null, execModeError: null,
    discovered: opts.discovered ?? [], discoverAvailable: opts.discoverAvailable ?? false, ...opts.pairsState,
  })
  const sync = createSnapshotStore<ConnectionsSyncState>({
    status: { deviceId: 'server', pairs: opts.sync ?? [syncPair()], pins: [], log: [] },
    conflicts: opts.conflicts ?? [], pending: [], pins: [], log: [], report: null,
    phase: 'ready', busy: false, notice: null, working: {}, itemErrors: {},
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('connections', { en, zh })
  locale.setLocale('en')
  const actions = {
    load: vi.fn(), loadSync: vi.fn(), invite: vi.fn(() => {
      pairs.update((state) => { state.invite = 'enpoi-pair:v1:code'; state.inviteExpiresAt = Date.now() + 600_000 })
    }),
    join: vi.fn(), accept: vi.fn(), deny: vi.fn(), remove: vi.fn(), rename: vi.fn(), rekey: vi.fn(), dismiss: vi.fn(),
    dismissSync: vi.fn(), setPageVisible: vi.fn(), cancelJoin: vi.fn(),
    setMode: vi.fn(), setModes: vi.fn(), undo: vi.fn(), setKeys: vi.fn(), setGrants: vi.fn(),
    setAutoApply: vi.fn(), syncNow: vi.fn(), cancel: vi.fn(), setExecMode: vi.fn(), approveTailnet: vi.fn(),
    pin: vi.fn(), unpin: vi.fn(), resolve: vi.fn(), applyDeletion: vi.fn(), keepDeletion: vi.fn(), setup: vi.fn(),
    peerSessions: vi.fn(async () => ({
      device: 'mainpc', access: 'all', sessions: [{
        sessionId: 'session-remote', title: 'Remote task', running: true, lastActivity: Date.now(),
      }],
    })),
    openPeerSession: vi.fn((_deviceId: string, _sessionId: string, onFrame: (frame: unknown) => void) => {
      onFrame({
        type: 'snapshot', cursor: 1,
        records: [{ seq: 1, time: Date.now(), type: 'user/message', data: { content: [{ type: 'text', text: 'hello from peer' }] } }],
      })
      return vi.fn()
    }),
  }
  const props = {
    ...actions, usePairs: bindSnapshotSelector(pairs), useSync: bindSnapshotSelector(sync),
    t: locale.bind('connections'), remoteEnabled: opts.remoteEnabled ?? true,
    ...(opts.peerAdmin === undefined ? {} : { peerAdmin: opts.peerAdmin }),
  } as unknown as Parameters<typeof ConnectionsDevices>[0]
  render(<ConnectionsDevices {...props} />)
  return { actions, pairs, sync }
}

describe('Devices card', () => {
  it('shows each device as one collapsed line and expands into its own sync settings', () => {
    const { actions } = setup()
    const head = screen.getByRole('button', { name: /mainpc/ })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('list', { name: en.syncMatrix })).toBeNull()
    fireEvent.click(head)
    const categories = screen.getByRole('list', { name: en.syncMatrix })
    const skills = within(categories).getByRole('combobox', { name: en.syncCategorySkills }) as HTMLSelectElement
    expect(skills.value).toBe('both')
    fireEvent.change(skills, { target: { value: 'receive' } })
    expect(actions.setMode).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'mainpc' }), 'skills', 'receive')
    fireEvent.click(screen.getByRole('button', { name: en.syncNow }))
    expect(actions.syncNow).toHaveBeenCalledWith('mainpc')
  })

  it('renders an offline device gray with its real last-seen, never green', () => {
    setup({ pairs: [device({ online: false, lastSeen: Date.now() - 9 * 3_600_000, lastError: 'connect ECONNREFUSED' })] })
    const head = screen.getByRole('button', { name: /mainpc/ })
    expect(head.textContent).toContain(en.offline)
    expect(head.textContent).toContain('9 h ago')
  })

  it('offers the one-time setup for a fresh pair and runs the chosen strategy', () => {
    const { actions } = setup({ sync: [syncPair({ setupNeeded: true, modes: matrix<ConnectionsSyncMode>('off') })] })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    fireEvent.click(screen.getByRole('button', { name: /Use mainpc’s settings here/ }))
    expect(actions.setup).toHaveBeenCalledWith('mainpc', 'adopt-theirs')
  })

  it('lists conflicts under the device with a readable summary and working actions', () => {
    const conflict = {
      id: 'c1', category: 'default-model', itemId: 'default', deviceId: 'mainpc', mine: 'a', theirs: 'b',
      mineVector: {}, theirsVector: {}, summary: 'default model: kilo/a (here) vs opencode/b (mainpc)', at: 1,
    } as ConnectionsSyncConflict
    const { actions } = setup({ conflicts: [conflict] })
    const head = screen.getByRole('button', { name: /mainpc/ })
    expect(head.textContent).toContain('1 to review')
    fireEvent.click(head)
    const region = screen.getByRole('region', { name: en.needsAttention })
    expect(region.textContent).toContain('default model: kilo/a (here) vs opencode/b (mainpc)')
    fireEvent.click(within(region).getByRole('button', { name: en.syncTakeTheirs }))
    expect(actions.resolve).toHaveBeenCalledWith('mainpc', 'c1', 'theirs')
  })

  it('busies only the pressed conflict row and keeps the others actionable', () => {
    const make = (id: string, itemId: string) => ({
      id, category: 'providers', itemId, deviceId: 'mainpc', mine: 'a', theirs: 'b', mineVector: {}, theirsVector: {}, at: 1,
    }) as ConnectionsSyncConflict
    const { sync } = setup({ conflicts: [make('c1', 'kilo'), make('c2', 'openrouter')] })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    act(() => { sync.update((state) => { state.working = { c1: 'theirs' }; state.itemErrors = { c2: 'peer refused' } }) })
    const rows = within(screen.getByRole('region', { name: en.needsAttention })).getAllByRole('listitem')
    expect(rows[0]?.textContent).toContain(en.conflictDecidedApplying.replace('{device}', 'mainpc'))
    expect(within(rows[0] as HTMLElement).getAllByRole('button').every(b => (b as HTMLButtonElement).disabled)).toBe(true)
    expect(within(rows[1] as HTMLElement).getAllByRole('button').every(b => !(b as HTMLButtonElement).disabled)).toBe(true)
    expect(within(rows[1] as HTMLElement).getByRole('alert').textContent).toBe('peer refused')
  })

  it('opens the pair dialog and shows the waiting state after a join', () => {
    const { pairs } = setup()
    fireEvent.click(screen.getByRole('button', { name: en.pairShort }))
    const dialog = screen.getByRole('dialog', { name: en.pairSheetTitle })
    expect(within(dialog).getByRole('img', { name: en.pairCodeTitle })).toBeTruthy()
    pairs.update((state) => { state.joining = { hostName: 'serverlocal', fingerprint: 'ffee', at: Date.now() } })
    return waitFor(() => {
      expect(within(screen.getByRole('dialog', { name: en.pairSheetTitle })).getByText(/Waiting for serverlocal to accept/)).toBeTruthy()
    })
  })

  it('stacks the QR preview above the open pair dialog and Escape closes only the preview', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: en.pairShort }))
    const dialog = screen.getByRole('dialog', { name: en.pairSheetTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: en.pairCodeTitle }))
    const dialogs = screen.getAllByRole('dialog')
    // The preview is portaled after the sheet, so it paints on top of it.
    expect(dialogs.at(-1)?.getAttribute('aria-label')).toBe(en.pairCodeTitle)
    const all = [...document.body.children]
    const previewRoot = dialogs.at(-1)?.closest('body > *')
    const sheetRoot = dialog.closest('body > *')
    expect(all.indexOf(previewRoot as Element)).toBeGreaterThan(all.indexOf(sheetRoot as Element))
    fireEvent.keyDown(dialogs.at(-1) as Element, { key: 'Escape' })
    await waitFor(() => { expect(screen.getAllByRole('dialog')).toHaveLength(1) })
    expect(screen.getByRole('dialog', { name: en.pairSheetTitle })).toBeTruthy()
  })

  it('fails soft when setup and run state carry error objects and odd phase fields', () => {
    const broken = syncPair({
      setupNeeded: true,
      setup: {
        strategy: 'adopt-theirs', categories: ['settings'], phase: 'error', peerPending: true, startedAt: 1,
        // A Host that serialized a thrown FileLockError yields an object here.
        lastError: { code: 'FILE_LOCK_TIMEOUT', message: 'atomic-write: timed out waiting for the writer lock' } as unknown as string,
      },
      runState: {
        runId: 'r1', deviceId: 'mainpc', phase: 'pull', category: 'not-a-category' as never,
        index: 14, total: 15, applied: 0, pushed: 0, conflicted: 0, pending: 0, blocked: 0,
        startedAt: 1, updatedAt: 1, deadline: 2,
        categoryErrors: { settings: { message: 'settings failed' } as unknown as string },
      },
    })
    expect(() => setup({ sync: [broken] })).not.toThrow()
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    expect(screen.getByText(/FILE_LOCK_TIMEOUT/)).toBeTruthy()
    expect(screen.getByText(en.setupPeerPending.replace('{device}', 'mainpc'))).toBeTruthy()
  })

  it('contains a device render failure in its own card with retry', () => {
    // React logs the caught error; silence it so the suite output stays clean.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { spy.mockRestore() })
    // A non-string name would be an invalid React child; the card boundary must
    // catch it instead of taking down the whole Connections page.
    setup({ pairs: [device({ name: { boom: true } as unknown as string })] })
    expect(screen.getByText(en.cardCrashed)).toBeTruthy()
    expect(screen.getByRole('button', { name: en.retry })).toBeTruthy()
  })

  it('lists a paired device Sessions and opens the read-only viewer', async () => {
    const { actions } = setup()
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    fireEvent.click(screen.getByRole('button', { name: en.peerSessions }))
    await waitFor(() => { expect(screen.getByText('Remote task')).toBeTruthy() })
    expect(actions.peerSessions).toHaveBeenCalledWith('mainpc')
    fireEvent.click(screen.getByRole('button', { name: en.peerSessionOpen }))
    await waitFor(() => { expect(document.querySelector('[data-peer-viewer]')?.textContent).toContain('hello from peer') })
    expect(actions.openPeerSession).toHaveBeenCalledWith('mainpc', 'session-remote', expect.any(Function))
    fireEvent.click(within(document.querySelector('[data-peer-viewer]') as HTMLElement).getByRole('button', { name: en.dismiss }))
    await waitFor(() => { expect(document.querySelector('[data-peer-viewer]')).toBeNull() })
  })

  it('disables pairing while Remote connection is off', () => {
    setup({ remoteEnabled: false })
    expect((screen.getByRole('button', { name: en.pairShort }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the commands and files control with Allow / Ask / Off and saves a change', () => {
    const { actions } = setup({ pairs: [device({ execMode: 'ask' })] })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const control = screen.getByRole('tablist', { name: en.execModeLabel })
    expect(within(control).getByRole('tab', { name: en.execModeAllow })).toBeTruthy()
    expect(within(control).getByRole('tab', { name: en.execModeAsk }).getAttribute('aria-selected')).toBe('true')
    expect(within(control).getByRole('tab', { name: en.execModeOff })).toBeTruthy()
    expect(screen.getByText(en.execModeHint)).toBeTruthy()
    fireEvent.click(within(control).getByRole('tab', { name: en.execModeAllow }))
    expect(actions.setExecMode).toHaveBeenCalledWith('mainpc', 'allow')
  })

  it('hides the commands and files control on an older host', () => {
    setup({ pairs: [device()] })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    expect(screen.queryByRole('tablist', { name: en.execModeLabel })).toBeNull()
  })

  it('keeps the commands and files control changeable while the peer is offline', () => {
    const { actions } = setup({ pairs: [device({ execMode: 'ask', online: false })] })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const control = screen.getByRole('tablist', { name: en.execModeLabel })
    for (const name of [en.execModeAllow, en.execModeAsk, en.execModeOff]) {
      expect((within(control).getByRole('tab', { name }) as HTMLButtonElement).disabled).toBe(false)
    }
    expect(screen.getByText(en.execModeHint)).toBeTruthy()
    fireEvent.click(within(control).getByRole('tab', { name: en.execModeOff }))
    expect(actions.setExecMode).toHaveBeenCalledWith('mainpc', 'off')
  })

  it('keeps the commands and files control changeable while this host remote switch is off', () => {
    const { actions } = setup({ pairs: [device({ execMode: 'ask' })], remoteEnabled: false })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const control = screen.getByRole('tablist', { name: en.execModeLabel })
    expect((within(control).getByRole('tab', { name: en.execModeOff }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(within(control).getByRole('tab', { name: en.execModeOff }))
    expect(actions.setExecMode).toHaveBeenCalledWith('mainpc', 'off')
  })

  it('locks the commands and files control when this host is unreachable', () => {
    setup({ pairs: [device({ execMode: 'ask' })], pairsState: { phase: 'failed' } })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const control = screen.getByRole('tablist', { name: en.execModeLabel })
    for (const name of [en.execModeAllow, en.execModeAsk, en.execModeOff]) {
      expect((within(control).getByRole('tab', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect(screen.getByText(en.execModeHostUnreachable)).toBeTruthy()
  })

  it('shows a save failure under the commands and files control regardless of the peer online state', () => {
    setup({
      pairs: [device({ execMode: 'ask', online: false })],
      pairsState: { execModeError: { deviceId: 'mainpc', message: 'boom' } },
    })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    expect(screen.getByRole('alert').textContent).toBe(en.execModeFailed.replace('{error}', 'boom'))
  })

  it('puts this device first and shows admin version, update, and restart actions', async () => {
    const dashboard: AdminDashboard = {
      self: {
        key: 'self', alias: 'self', device: 'self', self: true, online: true,
        info: {
          version: '2.83.0', channel: 'stable', commit: 'abcdef123456', uptimeSec: 10, sleepMode: 'unknown',
          update: { service: 'ready', state: 'current', prepared: false },
        },
      },
      devices: [{
        key: 'mainpc', alias: 'mainpc', device: 'mainpc', self: false, online: true,
        info: {
          version: '2.83.0', channel: 'stable', commit: 'abcdef123456', uptimeSec: 10, sleepMode: 'unknown',
          update: { service: 'ready', state: 'available', latestVersion: '2.84.0', prepared: false },
        },
      }],
      checkedAt: 1,
    }
    const peerAdmin: PeerAdminFace = {
      status: vi.fn(async () => ({ ok: true as const, value: dashboard })),
      update: vi.fn(async () => ({ ok: true as const, value: { ok: true, accepted: true } })),
      restart: vi.fn(async () => ({ ok: true as const, value: { ok: true, scheduled: true, note: 'scheduled' } })),
    }
    setup({ peerAdmin })
    await waitFor(() => { expect(screen.getAllByText(/2\.83\.0/).length).toBeGreaterThan(0) })
    const rows = screen.getAllByRole('listitem')
    expect(rows[0]?.textContent).toContain(en.adminThisDevice)
    const mainpc = screen.getByRole('button', { name: /mainpc/ })
    expect(mainpc.textContent).toContain('2.83.0')
    expect(mainpc.textContent).toContain(en.adminUpdateAvailable.replace('{version}', '2.84.0'))
    fireEvent.click(mainpc)
    expect(screen.getByText(en.agentAccess)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.adminRestart }))
    expect(peerAdmin.restart).toHaveBeenCalledWith({ device: 'mainpc' })
  })

  it('shows a long offline error as one short line and the full text in details', () => {
    const longError = `connect ECONNREFUSED 100.64.0.2:3080 ${'detail '.repeat(40)}end-of-error`
    setup({ pairs: [device({ online: false, lastError: longError })] })
    const head = screen.getByRole('button', { name: /mainpc/ })
    expect(head.textContent).toContain('connect ECONNREFUSED 100.64.0.2:3080')
    expect(head.textContent).not.toContain('end-of-error')
    fireEvent.click(head)
    expect(screen.getByText(new RegExp('end-of-error'))).toBeTruthy()
  })

  it('shows the full offline error in details even before sync state loads', () => {
    const longError = `connect ECONNREFUSED 100.64.0.2:3080 ${'detail '.repeat(40)}end-of-error`
    setup({ pairs: [device({ online: false, lastError: longError })], sync: [] })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    expect(screen.getByText(new RegExp('end-of-error'))).toBeTruthy()
  })

  it('confirms provider-keys inline before enabling a direction and turns off immediately', () => {
    const { actions } = setup()
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const keys = screen.getByRole('combobox', { name: en.syncCategoryKeys }) as HTMLSelectElement
    fireEvent.change(keys, { target: { value: 'send' } })
    // Never silent: the change waits for one inline confirmation.
    expect(actions.setMode).not.toHaveBeenCalled()
    const confirm = screen.getByRole('group', { name: en.syncKeysConfirmTitle })
    expect(confirm.textContent).toContain(en.syncKeysConfirmBody.replace('{device}', 'mainpc').replace('{mode}', en.syncModeSend))
    fireEvent.click(within(confirm).getByRole('button', { name: en.syncConfirm }))
    expect(actions.setMode).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'mainpc' }), 'provider-keys', 'send')

    // Cancelling leaves the mode untouched.
    actions.setMode.mockClear()
    fireEvent.change(keys, { target: { value: 'both' } })
    fireEvent.click(within(screen.getByRole('group', { name: en.syncKeysConfirmTitle })).getByRole('button', { name: en.syncConfirmCancel }))
    expect(actions.setMode).not.toHaveBeenCalled()

    // Off is immediate and needs no confirmation.
    fireEvent.change(keys, { target: { value: 'off' } })
    expect(actions.setMode).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'mainpc' }), 'provider-keys', 'off')
    expect(screen.queryByRole('group', { name: en.syncKeysConfirmTitle })).toBeNull()
  })

  it('shows the standing-permissions toggle under an active permissions row with confirm before enabling', () => {
    const { actions } = setup({
      sync: [syncPair({
        modes: matrix<ConnectionsSyncMode>('off', { permissions: 'both' }),
        peerModes: matrix<ConnectionsSyncMode>('off', { permissions: 'both' }),
        effective: matrix('off' as never, { permissions: 'both' as never }),
        withGrants: false,
      })],
    })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const row = screen.getByRole('combobox', { name: en.syncCategoryPermissions }).closest('li') as HTMLElement
    // The toggle lives right under the row, not in Advanced.
    const toggle = within(row).getByRole('switch', { name: en.syncGrantsToggleShort })
    expect((toggle as HTMLInputElement).getAttribute('aria-checked')).toBe('false')
    // Rules-only note while grants are off and the flow is active.
    expect(row.textContent).toContain(en.syncRulesOnly)

    fireEvent.click(toggle)
    expect(actions.setGrants).not.toHaveBeenCalled()
    const confirm = within(row).getByRole('group', { name: en.syncGrantsConfirmTitle })
    fireEvent.click(within(confirm).getByRole('button', { name: en.syncConfirm }))
    expect(actions.setGrants).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'mainpc' }), true)
  })

  it('turns standing permissions off immediately and hides the toggle when permissions are off', () => {
    const { actions } = setup({
      sync: [syncPair({
        modes: matrix<ConnectionsSyncMode>('off', { permissions: 'both' }),
        peerModes: matrix<ConnectionsSyncMode>('off', { permissions: 'both' }),
        effective: matrix('off' as never, { permissions: 'both' as never }),
        withGrants: true,
      })],
    })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const row = screen.getByRole('combobox', { name: en.syncCategoryPermissions }).closest('li') as HTMLElement
    expect(row.textContent).not.toContain(en.syncRulesOnly)
    fireEvent.click(within(row).getByRole('switch', { name: en.syncGrantsToggleShort }))
    expect(actions.setGrants).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'mainpc' }), false)
    expect(within(row).queryByRole('group', { name: en.syncGrantsConfirmTitle })).toBeNull()
  })

  it('keeps no duplicate withKeys or withGrants switches in Advanced', () => {
    setup({
      sync: [syncPair({
        modes: matrix<ConnectionsSyncMode>('off', { permissions: 'both' }),
        peerModes: matrix<ConnectionsSyncMode>('off', { permissions: 'both' }),
        effective: matrix('off' as never, { permissions: 'both' as never }),
        withKeys: true,
        withGrants: true,
      })],
    })
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    const advanced = screen.getByText(en.advanced).closest('details') as HTMLElement
    expect(within(advanced).queryByRole('switch', { name: en.syncKeysToggleShort })).toBeNull()
    expect(within(advanced).queryByRole('switch', { name: en.syncGrantsToggleShort })).toBeNull()
    // The unrelated Advanced switches remain.
    expect(within(advanced).getByRole('switch', { name: en.syncAutoApply })).toBeTruthy()
  })

  it('hints that bulk mode leaves provider keys and grants off', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: /mainpc/ }))
    expect(screen.getByText(en.syncBulkHint)).toBeTruthy()
  })

  it('offers a discovered tailnet device with one Approve button', () => {
    const { actions } = setup({
      discovered: [{
        name: 'Laptop', address: '100.64.0.2', port: 3080, endpoint: 'http://100.64.0.2:3080', deviceId: 'laptop-id',
      }],
      discoverAvailable: true,
    })
    const row = screen.getByText('Laptop').closest('li') as HTMLElement
    expect(row.textContent).toContain(en.tailnetFound)
    const approve = within(row).getByRole('button', { name: en.tailnetApprove })
    fireEvent.click(approve)
    expect(actions.approveTailnet).toHaveBeenCalledWith('http://100.64.0.2:3080', 'Laptop')
  })
})
