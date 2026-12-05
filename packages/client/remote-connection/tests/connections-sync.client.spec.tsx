// @vitest-environment jsdom
/** The compact Sync card: device matrix, pins, only-when-present issues, activity. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  ConnectionsSyncCategory,
  ConnectionsSyncMode,
  ConnectionsSyncPair,
  ConnectionsSyncStatus,
} from '@deepseek-ai/dsh-connections-contract'
import { ConnectionsSync } from '../src/client/ConnectionsSync.tsx'
import type { ConnectionsSyncState } from '../src/client/sync-controller.ts'
import { en, zh } from '../src/client/connections-locales.ts'

afterEach(cleanup)

const CATEGORIES: readonly ConnectionsSyncCategory[] = [
  'providers', 'provider-keys', 'search', 'groups', 'catalog', 'default-model',
  'skills', 'plugins', 'mcp', 'roles', 'councils', 'presets', 'tool-groups', 'permissions', 'settings',
]

function matrix(
  overrides: Partial<Record<ConnectionsSyncCategory, ConnectionsSyncMode>> = {},
): Record<ConnectionsSyncCategory, ConnectionsSyncMode> {
  const result = {} as Record<ConnectionsSyncCategory, ConnectionsSyncMode>
  for (const category of CATEGORIES) result[category] = overrides[category] ?? 'off'
  return result
}

function pair(deviceId: string, name: string, overrides: Partial<ConnectionsSyncPair> = {}): ConnectionsSyncPair {
  return {
    deviceId,
    name,
    modes: matrix({ skills: 'both' }),
    peerModes: matrix(),
    effective: Object.fromEntries(CATEGORIES.map(category => [category, 'off'])) as Record<ConnectionsSyncCategory, 'off'>,
    autoApplyDeletions: false,
    withKeys: false,
    withGrants: false,
    pins: [],
    conflicts: 0,
    pending: 0,
    lastSyncAt: Date.now() - 60_000,
    ...overrides,
  }
}

function status(pairs: readonly ConnectionsSyncPair[]): ConnectionsSyncStatus {
  return { deviceId: 'device-a', pairs, pins: [], log: [] }
}

function setup(overrides: Partial<ConnectionsSyncState> = {}) {
  const store = createSnapshotStore<ConnectionsSyncState>({
    status: null,
    conflicts: [],
    pending: [],
    pins: [],
    log: [],
    report: null,
    phase: 'loading',
    busy: false,
    notice: null,
    ...overrides,
  })
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const locale = new LocaleRuntime(ctx)
  locale.register('connections', { en, zh })
  locale.setLocale('en')
  const t = locale.bind('connections')
  const actions = {
    load: vi.fn(), setMode: vi.fn(), setKeys: vi.fn(), setGrants: vi.fn(), syncNow: vi.fn(),
    pin: vi.fn(), unpin: vi.fn(), resolve: vi.fn(), applyDeletion: vi.fn(), keepDeletion: vi.fn(), dismiss: vi.fn(),
  }
  const props = { ...actions, useSync: bindSnapshotSelector(store), t } as unknown as Parameters<typeof ConnectionsSync>[0]
  render(<ConnectionsSync {...props} />)
  return { ...actions, store }
}

describe('sync card', () => {
  it('shows one muted line and no sub-sections when nothing is paired', () => {
    setup({ phase: 'ready', status: status([]) })
    expect(screen.getByText(en.syncNoPairs)).toBeTruthy()
    expect(screen.queryByText(en.syncConflicts)).toBeNull()
    expect(screen.queryByText(en.syncPending)).toBeNull()
    expect(screen.queryByText(en.syncAllClear)).toBeNull()
    expect(screen.queryByRole('button', { name: en.syncNow })).toBeNull()
  })

  it('renders a category matrix with segmented controls and no native select', () => {
    const { setMode } = setup({ phase: 'ready', status: status([pair('device-b', 'serverlocal')]) })
    const skills = screen.getByRole('tablist', { name: `serverlocal ${en.syncCategorySkills}` })
    expect(within(skills).getByRole('tab', { name: en.syncModeBoth }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('combobox')).toBeNull()
    fireEvent.click(within(skills).getByRole('tab', { name: en.syncModeReceive }))
    expect(setMode).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'device-b' }), 'skills', 'receive')
  })

  it('drives keys, grants, and sync now from the compact device header', () => {
    const { setKeys, setGrants, syncNow } = setup({ phase: 'ready', status: status([pair('device-b', 'serverlocal')]) })
    fireEvent.click(screen.getByRole('switch', { name: en.syncKeysToggle }))
    expect(setKeys).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'device-b' }), true)
    fireEvent.click(screen.getByRole('switch', { name: en.syncGrantsToggle }))
    expect(setGrants).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'device-b' }), true)
    fireEvent.click(screen.getByRole('button', { name: en.syncNow }))
    expect(syncNow).toHaveBeenCalledWith('device-b')
  })

  it('expands a pin count chip inline and unpins one item', () => {
    const { unpin } = setup({
      phase: 'ready',
      status: status([pair('device-b', 'serverlocal')]),
      pins: [{ category: 'skills', itemId: 'sync-proof', key: 'skills:sync-proof' }],
    })
    const chip = screen.getByRole('button', { name: en.syncPinsCount.replace('{count}', '1') })
    expect(screen.queryByText('sync-proof')).toBeNull()
    fireEvent.click(chip)
    expect(screen.getByText('sync-proof')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.syncUnpin }))
    expect(unpin).toHaveBeenCalledWith('skills', 'sync-proof')
  })

  it('collapses per device and opens the first one by default', () => {
    setup({ phase: 'ready', status: status([pair('device-b', 'serverlocal'), pair('device-c', 'Pixel 9')]) })
    expect(screen.getByRole('tablist', { name: `serverlocal ${en.syncCategorySkills}` })).toBeTruthy()
    expect(screen.queryByRole('tablist', { name: `Pixel 9 ${en.syncCategorySkills}` })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pixel 9' }))
    expect(screen.getByRole('tablist', { name: `Pixel 9 ${en.syncCategorySkills}` })).toBeTruthy()
  })

  it('says everything is in sync when no issues are open', () => {
    setup({ phase: 'ready', status: status([pair('device-b', 'serverlocal')]) })
    expect(screen.getByText(en.syncAllClear)).toBeTruthy()
    expect(screen.queryByText(en.syncConflicts)).toBeNull()
    expect(screen.queryByText(en.syncPending)).toBeNull()
  })

  it('renders compact conflict rows with the three resolutions', () => {
    const { resolve } = setup({
      phase: 'ready',
      status: status([pair('device-b', 'serverlocal')]),
      conflicts: [{
        id: 'conflict-1', category: 'providers', itemId: 'openai', deviceId: 'device-b',
        mine: { label: 'Mine' }, theirs: { label: 'Theirs' }, mineVector: {}, theirsVector: {}, at: 1,
      }],
    })
    expect(screen.queryByText(en.syncAllClear)).toBeNull()
    expect(screen.getByText('openai')).toBeTruthy()
    expect(screen.getByText(`${en.syncCategoryProviders} · ${en.syncFrom.replace('{device}', 'serverlocal')}`)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.syncKeepMine }))
    expect(resolve).toHaveBeenCalledWith('device-b', 'conflict-1', 'mine')
    fireEvent.click(screen.getByRole('button', { name: en.syncTakeTheirs }))
    expect(resolve).toHaveBeenCalledWith('device-b', 'conflict-1', 'theirs')
    fireEvent.click(screen.getByRole('button', { name: en.syncKeepBoth }))
    expect(resolve).toHaveBeenCalledWith('device-b', 'conflict-1', 'both')
  })

  it('renders compact pending-deletion rows with apply and keep', () => {
    const { applyDeletion, keepDeletion } = setup({
      phase: 'ready',
      status: status([pair('device-b', 'serverlocal')]),
      pending: [{ id: 'pending-1', category: 'skills', itemId: 'old-skill', deviceId: 'device-b', vector: {}, at: 1 }],
    })
    expect(screen.queryByText(en.syncAllClear)).toBeNull()
    expect(screen.getByText('old-skill')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.syncApply }))
    expect(applyDeletion).toHaveBeenCalledWith('device-b', 'pending-1')
    fireEvent.click(screen.getByRole('button', { name: en.syncKeep }))
    expect(keepDeletion).toHaveBeenCalledWith('device-b', 'pending-1')
  })

  it('keeps activity collapsed until opened and shows the last entries', () => {
    setup({
      phase: 'ready',
      status: status([pair('device-b', 'serverlocal')]),
      log: [{ at: Date.now(), level: 'info', message: 'pushed skills' }],
    })
    const summary = screen.getByText(en.syncActivity.replace('{count}', '1'))
    expect(summary.closest('details')?.hasAttribute('open')).toBe(false)
    fireEvent.click(summary)
    expect(screen.getByText('pushed skills')).toBeTruthy()
  })
})

describe('keys warning accessibility', () => {
  it('renders a focusable info button with a tooltip before keys are enabled', () => {
    setup({ phase: 'ready', status: status([pair('device-b', 'serverlocal')]) })
    const info = screen.getByRole('button', { name: en.syncKeysInfoLabel })
    expect(info.getAttribute('aria-describedby')).toBeTruthy()
    expect(info.getAttribute('aria-expanded')).toBe('false')
    const tipId = info.getAttribute('aria-describedby')!
    const tip = document.getElementById(tipId)
    expect(tip).toBeTruthy()
    expect(tip!.getAttribute('role')).toBe('tooltip')
    expect(tip!.hidden).toBe(true)
    // Keyboard/pointer focus both open it; it is not a decorative aria-hidden icon.
    fireEvent.focus(info)
    expect(document.getElementById(tipId)!.hidden).toBe(false)
    expect(document.getElementById(tipId)!.textContent).toContain(en.syncKeysWarning)
  })

  it('renders the peer mode and effective flow on each category row', () => {
    setup({
      phase: 'ready',
      status: status([pair('device-b', 'serverlocal', {
        peerModes: matrix({ skills: 'send' }),
        effective: Object.fromEntries(CATEGORIES.map(category => [category, category === 'skills' ? 'receive' : 'off'])) as never,
      })]),
    })
    expect(screen.getByText(en.syncPeerMode.replace('{mode}', en.syncModeSend))).toBeTruthy()
    const flowLabels = screen.getAllByText(en.syncFlowReceive)
    expect(flowLabels.length).toBeGreaterThan(0)
  })
})
