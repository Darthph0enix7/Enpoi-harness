// @vitest-environment jsdom
/**
 * UpdateIndicator: pill visibility per state (available, executing,
 * prepared, landed), dialog content (versions, channel, notes), the offer /
 * restart / retry actions, the prepare and apply progress panels, the
 * failure surface, and the one-time toast.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { UpdateIndicator } from '../src/client/UpdateIndicator.tsx'
import type { UpdateUiState } from '../src/client/controller.ts'
import type { UpdateRunWire } from '../src/client/rpc.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

function run(overrides: Partial<UpdateRunWire> = {}): UpdateRunWire {
  return {
    runId: 'run1',
    target: '0.1.7-enpoi.2.84',
    channel: 'stable',
    mode: 'prepare',
    rung: 'two-phase',
    phase: 'preparing',
    step: 0,
    steps: 9,
    lastLine: '',
    startedAt: '2026-10-13T12:00:00.000Z',
    pid: 4242,
    logPath: '/home/dsh/update-check/run.log',
    result: null,
    launcher: 'setsid',
    staged: false,
    logTail: [],
    ...overrides,
  }
}

function mount(initial: Partial<UpdateUiState> = {}) {
  const store = createSnapshotStore<UpdateUiState>({
    status: null,
    run: null,
    dialogOpen: false,
    busy: false,
    actionError: null,
    checking: false,
    checkError: null,
    toastVersion: null,
    notice: null,
    progress: null,
    streaming: false,
    ...initial,
  })
  const actions = {
    open: vi.fn(),
    close: vi.fn(),
    start: vi.fn(),
    apply: vi.fn(),
    retry: vi.fn(),
    skip: vi.fn(),
    cancel: vi.fn(),
    checkNow: vi.fn(),
    recover: vi.fn(),
    toastDone: vi.fn(),
  }
  const props = {
    actions,
    useUpdate: bindSnapshotSelector(store),
    t: makeTranslate(en),
  } as unknown as Parameters<typeof UpdateIndicator>[0]
  return { ...render(<UpdateIndicator {...props} />), store, actions }
}

const availableStatus = {
  state: 'available' as const,
  current: { version: '0.1.7-enpoi.2.81', commit: 'abc1234', channel: 'stable' },
  latest: {
    version: '0.1.7-enpoi.2.84',
    commit: 'def5678',
    releasedAt: '2026-10-13T12:00:00.000Z',
    notes: ['feat(update): in-app updates', 'fix(web): reconnect'],
  },
}

const currentStatus = {
  state: 'current' as const,
  current: { version: '0.1.7-enpoi.2.81', commit: 'abc1234', channel: 'stable' },
}

describe('UpdateIndicator pill', () => {
  const invisibleStates: [string, UpdateUiState['status']][] = [
    ['unknown', null],
    ['current', { ...availableStatus, state: 'current' }],
    ['dismissed', { ...availableStatus, state: 'dismissed' }],
  ]
  it.each(invisibleStates)('renders no pill while %s', (_state, status) => {
    mount({ status })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
  })

  it('renders the available pill as exactly "Update" — no version, no arrow', () => {
    const { actions } = mount({ status: availableStatus })
    const pill = document.querySelector('[data-dsh-update-indicator]')
    expect(pill?.getAttribute('data-dsh-update-indicator')).toBe('available')
    expect(pill?.textContent).toBe('Update')
    expect(pill?.textContent).not.toContain('0.1.7')
    expect(pill?.textContent).not.toContain('↑')
    // The accessible name is version-free too; the dialog carries the details.
    expect(pill?.getAttribute('aria-label')).toBe('View available update')
    expect(pill?.getAttribute('aria-label')).not.toContain('0.1.7')
    // The accent class rides the available state (the stylesheet assertion in
    // styles.client.spec.ts pins the subtle brand token it resolves to).
    expect(pill?.className).toContain('pill')
    fireEvent.click(pill!)
    expect(actions.open).toHaveBeenCalledTimes(1)
  })

  it('renders the executing pill while preparing or applying', () => {
    const preparing = mount({ status: availableStatus, run: run({ step: 3, phase: 'preparing' }) })
    const pill = document.querySelector('[data-dsh-update-indicator]')
    expect(pill?.getAttribute('data-dsh-update-indicator')).toBe('updating')
    expect(pill?.textContent).toContain(en['indicator.updating'])
    expect(pill?.getAttribute('aria-label')).toBe('Updating: step 3/9')
    preparing.unmount()
    mount({ status: availableStatus, run: run({ mode: 'apply', phase: 'applying', step: 8 }) })
    expect(document.querySelector('[data-dsh-update-indicator]')?.getAttribute('data-dsh-update-indicator')).toBe('updating')
  })

  it('renders the distinct prepared pill (Restart to update) with the target version', () => {
    const { actions } = mount({ status: availableStatus, run: run({ phase: 'prepared', step: 7, staged: true }) })
    const pill = document.querySelector('[data-dsh-update-indicator]')
    expect(pill?.getAttribute('data-dsh-update-indicator')).toBe('prepared')
    expect(pill?.textContent).toContain(en['indicator.prepared'])
    expect(pill?.getAttribute('aria-label')).toBe('Update ready — restart to finish')
    fireEvent.click(pill!)
    expect(actions.open).toHaveBeenCalledTimes(1)
  })

  it('hides the pill once a run landed and keeps it after a failure (retry path)', () => {
    const landed = mount({
      status: availableStatus,
      run: run({ result: 'success', phase: 'success', step: 9, mode: 'apply', target: availableStatus.latest.version }),
    })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
    landed.unmount()
    mount({ status: availableStatus, run: run({ result: 'failed', phase: 'failed' }) })
    expect(document.querySelector('[data-dsh-update-indicator]')).not.toBeNull()
  })

  it('stays hidden for terminal cancelled/failed/no-op records while the install is current', () => {
    const current = currentStatus
    mount({ status: current, run: run({ observed: true, launcher: 'external', phase: 'cancelled', result: 'cancelled' }) })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
    cleanup()
    mount({ status: current, run: run({ phase: 'failed', result: 'failed' }) })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
    cleanup()
    // A no-op prepare's terminal success (already up to date, nothing
    // staged) keeps the pill hidden too.
    mount({ status: current, run: run({ phase: 'success', result: 'success', staged: false }) })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
  })

  it('renders the Update pill while available even when a stale landed record persists (the live bug)', () => {
    // The owner's PC shape: run.json still carries the PREVIOUS update's
    // terminal success (target 2.90) while the catalog offers 2.91. The old
    // unscoped landed-run guard hid the pill forever.
    mount({
      status: availableStatus,
      run: run({ mode: 'apply', phase: 'success', result: 'success', step: 9, target: '0.1.7-enpoi.2.81' }),
    })
    const pill = document.querySelector('[data-dsh-update-indicator]')
    expect(pill).not.toBeNull()
    expect(pill?.tagName).toBe('BUTTON')
    expect(pill?.getAttribute('data-dsh-update-indicator')).toBe('available')
    expect(pill?.textContent).toBe('Update')
    expect((pill as HTMLElement).style.display).not.toBe('none')
    expect(pill?.hasAttribute('hidden')).toBe(false)
  })

  it('re-arms the pill when a newer version follows a landed run, and for a dismissed release', () => {
    // Landed 2.84, catalog now offers 2.85: the pill re-arms.
    const newer = { ...availableStatus, latest: { ...availableStatus.latest, version: '0.1.7-enpoi.2.85' } }
    mount({ status: newer, run: run({ result: 'success', phase: 'success', step: 9, mode: 'apply', target: '0.1.7-enpoi.2.84' }) })
    expect(document.querySelector('[data-dsh-update-indicator]')?.textContent).toBe('Update')
    cleanup()
    // Dismissed: hidden; a newer catalog version re-arms it.
    mount({ status: { ...availableStatus, state: 'dismissed' } })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
    cleanup()
    mount({ status: { ...newer, state: 'dismissed' } })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
    cleanup()
    mount({ status: newer })
    expect(document.querySelector('[data-dsh-update-indicator]')?.textContent).toBe('Update')
  })

  it('keeps the pill hidden through a terminal-success run that landed the offered release', () => {
    mount({
      status: availableStatus,
      run: run({ mode: 'apply', phase: 'success', result: 'success', step: 9, target: availableStatus.latest.version }),
    })
    expect(document.querySelector('[data-dsh-update-indicator]')).toBeNull()
  })
})

describe('UpdateIndicator dialog', () => {
  it('renders versions, channel, notes, and the three offer actions', () => {
    const { actions } = mount({ status: availableStatus, dialogOpen: true })
    expect(document.querySelector('[data-dsh-update-versions]')?.textContent)
      .toBe('0.1.7-enpoi.2.81 → 0.1.7-enpoi.2.84')
    expect(screen.getByText('Channel: stable')).toBeTruthy()
    const notes = document.querySelectorAll('[data-dsh-update-notes] li')
    expect(notes).toHaveLength(2)
    expect(notes[0]?.textContent).toBe('feat(update): in-app updates')

    fireEvent.click(screen.getByRole('button', { name: en['action.updateNow'] }))
    expect(actions.start).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en['action.later'] }))
    expect(actions.close).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en['action.skip'] }))
    expect(actions.skip).toHaveBeenCalledTimes(1)
  })

  it('collapses a long changelog so the footer actions stay reachable', () => {
    const notes = Array.from({ length: 40 }, (_, index) => `fix(surface): a fairly long commit subject number ${String(index)}`)
    mount({ status: { ...availableStatus, latest: { ...availableStatus.latest, notes } }, dialogOpen: true })
    expect(document.querySelectorAll('[data-dsh-update-notes] li')).toHaveLength(8)
    expect(screen.getByRole('button', { name: en['action.updateNow'] })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['dialog.notesMore'].replace('{count}', '40') }))
    expect(document.querySelectorAll('[data-dsh-update-notes] li')).toHaveLength(40)
    fireEvent.click(screen.getByRole('button', { name: en['dialog.notesLess'] }))
    expect(document.querySelectorAll('[data-dsh-update-notes] li')).toHaveLength(8)
  })

  it('renders the empty-notes copy when the release carries none', () => {
    mount({
      status: { ...availableStatus, latest: { ...availableStatus.latest, notes: [] } },
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-notes]')).toBeNull()
    expect(screen.getByText(en['dialog.notesEmpty'])).toBeTruthy()
  })

  it('offers a quiet manual check with its checking state and failure line', async () => {
    const { actions, store } = mount({ status: availableStatus, dialogOpen: true })
    const check = document.querySelector('[data-dsh-update-check]')
    expect(check?.textContent).toBe(en['check.action'])
    fireEvent.click(check!)
    expect(actions.checkNow).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-dsh-update-check-error]')).toBeNull()

    store.set({ ...store.getSnapshot(), checking: true })
    await waitFor(() => {
      const checking = document.querySelector('[data-dsh-update-check]')
      expect(checking?.textContent).toBe(en['check.checking'])
      expect(checking?.hasAttribute('disabled')).toBe(true)
    })

    store.set({ ...store.getSnapshot(), checking: false, checkError: 'offline' })
    await waitFor(() => {
      expect(document.querySelector('[data-dsh-update-check]')?.textContent).toBe(en['check.action'])
      expect(document.querySelector('[data-dsh-update-check-error]')?.textContent).toBe('Check failed: offline')
    })
  })

  it('keeps Update now enabled for a skipped version and shows the skip hint', () => {
    const { actions } = mount({ status: { ...availableStatus, state: 'dismissed' }, dialogOpen: true })
    expect(document.querySelector('[data-dsh-update-skipped-hint]')?.textContent).toBe(en['dialog.skippedHint'])
    const button = screen.getByRole('button', { name: en['action.updateNow'] })
    expect(button.hasAttribute('disabled')).toBe(false)
    fireEvent.click(button)
    expect(actions.start).toHaveBeenCalledTimes(1)
  })

  it('renders the prepare progress panel with stage stepper, bar, details log, and no switch warning', () => {
    mount({
      status: availableStatus,
      run: run({ step: 4, phase: 'preparing', lastLine: '[4/9] dependencies and build' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-progress]')?.getAttribute('data-dsh-update-progress')).toBe('preparing')
    expect(screen.getByText(en['progress.preparing'])).toBeTruthy()
    expect(document.querySelector('[data-dsh-update-step]')?.textContent).toBe('Step 4/9')
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 44%')
    expect(document.querySelector('[data-dsh-update-stage][data-state="active"]')?.getAttribute('data-dsh-update-stage')).toBe('verify')
    expect(document.querySelector('[data-dsh-update-details]')).not.toBeNull()
    expect(document.querySelector('[data-dsh-update-log]')?.textContent).toBe('[4/9] dependencies and build')
    expect(screen.queryByText(en['progress.disconnectWarning'])).toBeNull()
  })

  it('drives the download bar from the size-watch byte line during the fetch steps', () => {
    mount({
      status: availableStatus,
      run: run({
        step: 2,
        phase: 'preparing',
        lastLine: '  ⏳ Downloading prebuilt harness: 270 MB of 360 MB (75%) (123s)',
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 75%')
    // The step label keeps its own text; only the bar follows the bytes.
    expect(document.querySelector('[data-dsh-update-step]')?.textContent).toBe('Step 2/9')
    expect(document.querySelector('[data-dsh-update-log]')?.textContent)
      .toBe('  ⏳ Downloading prebuilt harness: 270 MB of 360 MB (75%) (123s)')
    expect(document.querySelector('[data-dsh-update-download]')?.textContent).toContain('270.0 MB / 360.0 MB')
    expect(document.querySelector('[data-dsh-update-download]')?.textContent).toContain('75%')
  })

  it('drives the download bar from the fast-path chunk-engine line during the fetch steps', () => {
    mount({
      status: availableStatus,
      run: run({
        step: 2,
        phase: 'preparing',
        lastLine: '  ⏳ Fetching prebuilt release: [████████░░░░] 33% · 120.0/360.0 MB · 12.3 MB/s (33s)',
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 33%')
    expect(document.querySelector('[data-dsh-update-step]')?.textContent).toBe('Step 2/9')
  })

  it('drives the download bar from the CLI downloader line for observed runs', () => {
    mount({
      status: currentStatus,
      run: run({
        observed: true,
        launcher: 'external',
        step: 2,
        phase: 'preparing',
        lastLine: '[download] 75% (270.0/360.0 MB, 12.3 MB/s, ~5s remaining)',
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 75%')
    expect(document.querySelector('[data-dsh-update-step]')?.textContent).toBe('Step 2/9')
  })

  it('falls back to the step-derived bar without a parse or outside the fetch steps', () => {
    // A near-miss byte line (no size-watch "of" form, no bar form): no parse.
    mount({
      status: availableStatus,
      run: run({ step: 2, phase: 'preparing', lastLine: 'downloaded 120 MB (33%)' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 22%')
    cleanup()
    // A download-looking line past the switch step stays step-derived.
    mount({
      status: availableStatus,
      run: run({
        mode: 'apply',
        phase: 'applying',
        step: 8,
        lastLine: '[████████████] 100% · 360.0/360.0 MB · 0.0 MB/s',
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 89%')
    cleanup()
    // A record without a step total renders a zero bar, never a NaN width.
    mount({
      status: availableStatus,
      run: run({ step: 0, steps: 0, phase: 'preparing', lastLine: '' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 0%')
    cleanup()
    // A terminal success renders no progress bar at all.
    mount({
      status: availableStatus,
      run: run({
        mode: 'apply',
        phase: 'success',
        result: 'success',
        step: 9,
        lastLine: '[████████████] 100% · 360.0/360.0 MB · 0.0 MB/s',
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-progress]')).toBeNull()
  })

  it('renders the apply progress panel and the switch disconnect warning from step 8', () => {
    const applying = mount({
      status: availableStatus,
      run: run({ mode: 'apply', phase: 'applying', step: 5, lastLine: '[5/9] transport' }),
      dialogOpen: true,
    })
    expect(screen.getByText(en['progress.applying'])).toBeTruthy()
    expect(screen.queryByText(en['progress.disconnectWarning'])).toBeNull()
    applying.unmount()
    mount({
      status: availableStatus,
      run: run({ mode: 'apply', phase: 'applying', step: 8, lastLine: '[8/9] switch, service and backfill' }),
      dialogOpen: true,
    })
    expect(screen.getByText(en['progress.switching'])).toBeTruthy()
    expect(screen.getByText(en['progress.disconnectWarning'])).toBeTruthy()
  })

  it('renders a one-shot run with plain progress and the mid-run disconnect warning', () => {
    const early = mount({
      status: availableStatus,
      run: run({ mode: 'one-shot', rung: 'one-shot', phase: 'preparing', step: 4, lastLine: '[4/9] dependencies and build' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-indicator]')?.getAttribute('data-dsh-update-indicator')).toBe('updating')
    expect(document.querySelector('[data-dsh-update-progress]')).not.toBeNull()
    expect(screen.getByText(en['progress.preparing'])).toBeTruthy()
    expect(screen.queryByText(en['progress.disconnectWarning'])).toBeNull()
    expect(screen.queryByText(en['progress.prepared'])).toBeNull()
    early.unmount()
    mount({
      status: availableStatus,
      run: run({ mode: 'one-shot', rung: 'one-shot', phase: 'preparing', step: 8, lastLine: '[8/9] switch, service and backfill' }),
      dialogOpen: true,
    })
    expect(screen.getByText(en['progress.switching'])).toBeTruthy()
    expect(screen.getByText(en['progress.disconnectWarning'])).toBeTruthy()
    // A one-shot run owns its restart: no prepared section, no restart action.
    expect(document.querySelector('[data-dsh-update-prepared]')).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.restart'] })).toBeNull()
  })

  it('never renders the prepared state or restart affordance for a one-shot record', () => {
    mount({
      status: availableStatus,
      run: run({ mode: 'one-shot', rung: 'one-shot', phase: 'prepared', step: 7, staged: true }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-prepared]')).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.restart'] })).toBeNull()
    expect(document.querySelector('[data-dsh-update-indicator]')?.getAttribute('data-dsh-update-indicator')).toBe('available')
  })

  it('renders the prepared hint, [Restart to update] calling apply, and keeps the changelog visible', () => {
    const { actions } = mount({
      status: availableStatus,
      run: run({ phase: 'prepared', step: 7, staged: true }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-prepared]')).not.toBeNull()
    expect(screen.getByText(en['progress.prepared'])).toBeTruthy()
    // The changelog notes remain visible when prepared so the user can see what they are about to apply.
    expect(document.querySelector('[data-dsh-update-notes]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['action.restart'] }))
    expect(actions.apply).toHaveBeenCalledTimes(1)
    // No offer actions while prepared: the staged tree is applied, not replaced.
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
  })

  it('renders the staged target version in the header when an update is prepared even if status.latest lags', () => {
    mount({
      status: { ...availableStatus, latest: { ...availableStatus.latest, version: '0.1.7-enpoi.2.100' } },
      run: run({ phase: 'prepared', step: 7, staged: true, target: '0.1.7-enpoi.2.101' }),
      dialogOpen: true,
    })
    const versions = document.querySelector('[data-dsh-update-versions]')
    expect(versions?.textContent).toContain('0.1.7-enpoi.2.101')
    expect(versions?.textContent).toContain('0.1.7-enpoi.2.81')
  })

  it('offers Cancel while the run can still be stopped and hides it past the switch', () => {
    const preparing = mount({
      status: availableStatus,
      run: run({ phase: 'preparing', step: 4 }),
      dialogOpen: true,
    })
    const cancel = screen.getByRole('button', { name: en['action.cancel'] })
    fireEvent.click(cancel)
    expect(preparing.actions.cancel).toHaveBeenCalledTimes(1)
    preparing.unmount()

    // A two-phase apply is past the switch from its launch: never cancellable.
    mount({ status: availableStatus, run: run({ mode: 'apply', phase: 'applying', step: 5 }), dialogOpen: true })
    expect(screen.queryByRole('button', { name: en['action.cancel'] })).toBeNull()
    cleanup()

    // A one-shot run is cancellable until its switch step (8/9).
    mount({ status: availableStatus, run: run({ mode: 'one-shot', rung: 'one-shot', phase: 'preparing', step: 7 }), dialogOpen: true })
    expect(screen.getByRole('button', { name: en['action.cancel'] })).toBeTruthy()
    cleanup()
    mount({ status: availableStatus, run: run({ mode: 'one-shot', rung: 'one-shot', phase: 'preparing', step: 8 }), dialogOpen: true })
    expect(screen.queryByRole('button', { name: en['action.cancel'] })).toBeNull()
  })

  it('renders an observed (terminal-started) run through the same states', () => {
    // A live run synthesized from the engine marker: the executing pill, the
    // progress panel, and an offered Cancel — no special rendering.
    const observed = mount({
      status: availableStatus,
      run: run({ observed: true, launcher: 'external', phase: 'preparing', step: 3, lastLine: '[3/9] pnpm: corepack' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-indicator]')?.getAttribute('data-dsh-update-indicator')).toBe('updating')
    expect(document.querySelector('[data-dsh-update-progress]')).not.toBeNull()
    expect(screen.getByRole('button', { name: en['action.cancel'] })).toBeTruthy()
    observed.unmount()

    // An observed failure lights the failure surface; with nothing staged but
    // a release still offered, the only forward action is a fresh prepare
    // (Update now), never a replay of the dead run's apply.
    mount({
      status: availableStatus,
      run: run({ observed: true, launcher: 'external', phase: 'failed', result: 'failed', reason: 'the update run exited' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-failure]')?.getAttribute('data-dsh-update-failure')).toBe('failed')
    expect(screen.getByRole('button', { name: en['action.retry'] })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
  })

  it('renders the failed footer by what leads somewhere: Retry with a staged tree or a fresh prepare, nothing while current', () => {
    // A failed apply whose staged tree survived: Retry re-applies in place.
    const staged = mount({
      status: availableStatus,
      run: run({ mode: 'apply', phase: 'failed', result: 'failed', staged: true }),
      dialogOpen: true,
    })
    expect(screen.getByRole('button', { name: en['action.retry'] })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
    staged.unmount()
    // No staged tree, but a release is offered: a fresh prepare is the path.
    const fresh = mount({
      status: availableStatus,
      run: run({ phase: 'failed', result: 'failed', staged: false }),
      dialogOpen: true,
    })
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['action.retry'] }))
    expect(fresh.actions.start).toHaveBeenCalledTimes(1)
    fresh.unmount()
    // Status current and nothing staged: the record is historical — no
    // Retry/apply/recover action remains, only Close.
    mount({
      status: currentStatus,
      run: run({ observed: true, phase: 'cancelled', result: 'cancelled', staged: false, reason: 'Cancelled run 123' }),
      dialogOpen: true,
    })
    expect(screen.queryByRole('button', { name: en['action.retry'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
    expect(document.querySelector('[data-dsh-update-recover]')).toBeNull()
    // Only Close remains (besides the modal's own close control).
    expect(screen.getAllByRole('button', { name: en['action.close'] }).length).toBeGreaterThan(0)
  })

  it('offers Clear update state & retry on a failed record that kept a staged tree', () => {
    const { actions } = mount({
      status: availableStatus,
      run: run({
        mode: 'apply',
        phase: 'failed',
        result: 'failed',
        staged: true,
        reason: 'another update is already running (PID 30852)',
        logTail: ['[8/9] switch, service and backfill'],
      }),
      dialogOpen: true,
    })
    const block = document.querySelector('[data-dsh-update-recover]')
    expect(block).not.toBeNull()
    expect(screen.getByText(en['failure.recoverHint'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en['action.recover'] }))
    expect(actions.recover).toHaveBeenCalledTimes(1)
  })

  it('lets the host recoverable field drive recovery: true offers it, false suppresses it', () => {
    const offered = mount({
      status: availableStatus,
      run: run({ phase: 'failed', result: 'failed', staged: false, recoverable: true }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-recover]')).not.toBeNull()
    offered.unmount()
    // The field is present and says no: the reason text alone must not
    // re-offer recovery — the structured fact wins over the fallback regex.
    mount({
      status: availableStatus,
      run: run({
        phase: 'failed',
        result: 'failed',
        staged: false,
        recoverable: false,
        reason: 'an update is already running (run 1791962848-31835)',
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-recover]')).toBeNull()
  })

  it('suppresses recovery on a current status even when the host stamps recoverable', () => {
    // Nothing staged and nothing offered: recovery would start a fresh
    // prepare, which no release backs — the action would dead-end.
    mount({
      status: currentStatus,
      run: run({ phase: 'failed', result: 'failed', staged: false, recoverable: true }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-recover]')).toBeNull()
  })

  it('offers recovery for an already-running failure without a staged flag, and hides it otherwise', () => {
    const stale = mount({
      status: availableStatus,
      run: run({ phase: 'failed', result: 'failed', staged: false, reason: 'an update is already running (run 1791962848-31835)' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-recover]')).not.toBeNull()
    stale.unmount()
    mount({
      status: availableStatus,
      run: run({ phase: 'failed', result: 'failed', staged: false, reason: 'the prepare run exited before reporting a result' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-recover]')).toBeNull()
    // A rolled-back apply with a surviving staged tree also recovers.
    cleanup()
    mount({
      status: availableStatus,
      run: run({ mode: 'apply', phase: 'rolledback', result: 'rolledback', staged: true }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-recover]')).not.toBeNull()
  })

  it('renders a cancelled run with its own copy and a fresh prepare when it leads somewhere', () => {
    const { actions } = mount({
      status: availableStatus,
      run: run({ observed: true, launcher: 'external', phase: 'cancelled', result: 'cancelled', reason: 'Cancelled run 123: runner stopped' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-failure]')?.getAttribute('data-dsh-update-failure')).toBe('cancelled')
    expect(screen.getByText(en['result.cancelled'])).toBeTruthy()
    // Nothing staged: the offered action is a fresh prepare, not a replay.
    fireEvent.click(screen.getByRole('button', { name: en['action.updateNow'] }))
    expect(actions.start).toHaveBeenCalledTimes(1)
    expect(actions.retry).not.toHaveBeenCalled()
  })

  it('renders the starting copy and a zero bar before the first step', () => {
    mount({ status: availableStatus, run: run(), dialogOpen: true })
    expect(document.querySelector('[data-dsh-update-step]')?.textContent).toBe('Step 0/9')
    expect(document.querySelector('[data-dsh-update-fill]')?.getAttribute('style')).toContain('width: 0%')
    // An empty log shows the Details pane with no lines until the engine writes.
    expect(document.querySelector('[data-dsh-update-log]')?.textContent).toBe('')
  })

  it('renders the failure surface with the reason, the log tail, and Retry for a staged failure', () => {
    const { actions } = mount({
      status: availableStatus,
      run: run({
        result: 'failed',
        phase: 'failed',
        step: 4,
        staged: true,
        reason: 'the updater exited before reporting a result',
        logTail: ['[4/9] dependencies and build', 'unpacking archive'],
      }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-failure]')?.getAttribute('data-dsh-update-failure')).toBe('failed')
    expect(screen.getByText(en['result.failed'])).toBeTruthy()
    expect(document.querySelector('[data-dsh-update-reason]')?.textContent).toBe('the updater exited before reporting a result')
    expect(document.querySelector('[data-dsh-update-log]')?.textContent).toBe('[4/9] dependencies and build\nunpacking archive')
    fireEvent.click(screen.getByRole('button', { name: en['action.retry'] }))
    expect(actions.retry).toHaveBeenCalledTimes(1)
  })

  it('renders the rolled-back copy for a rolledback run', () => {
    mount({
      status: availableStatus,
      run: run({ mode: 'apply', result: 'rolledback', phase: 'rolledback', reason: 'dsh update FAILED; rolled back to 0.1.7-enpoi.2.81' }),
      dialogOpen: true,
    })
    expect(screen.getByText(en['result.rolledback'])).toBeTruthy()
  })

  it('qualifies a stamped source-build current version in the dialog and the toast', () => {
    mount({
      status: {
        ...availableStatus,
        current: { version: '0.1.7-enpoi.2+gbb12abc', commit: 'bb12abc', channel: 'stable' },
      },
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-versions]')?.textContent)
      .toBe('0.1.7-enpoi.2+gbb12abc (source build) → 0.1.7-enpoi.2.84')
    cleanup()
    mount({ status: availableStatus, toastVersion: '0.1.7-enpoi.2+gbb12abc' })
    expect(screen.getByRole('alert').textContent).toBe('Updated to 0.1.7-enpoi.2+gbb12abc (source build)')
  })

  it('renders the success line for a landed run', () => {
    mount({ status: availableStatus, run: run({ mode: 'apply', result: 'success', phase: 'success', step: 9 }), dialogOpen: true })
    expect(document.querySelector('[data-dsh-update-success]')?.textContent).toBe('Updated to 0.1.7-enpoi.2.84')
  })

  it('renders a clean success dialog with only a Close button when viewing a landed update', () => {
    const landedStatus = {
      state: 'current' as const,
      current: { version: '0.1.7-enpoi.2.84', commit: 'def5678', channel: 'beta' },
      latest: { version: '0.1.7-enpoi.2.84', commit: 'def5678', releasedAt: '2026-10-18T00:00:00Z', notes: ['fix: landed'] },
    }
    mount({
      status: landedStatus,
      run: run({ mode: 'apply', result: 'success', phase: 'success', step: 9, target: '0.1.7-enpoi.2.84' }),
      dialogOpen: true,
    })
    expect(document.querySelector('[data-dsh-update-success]')?.textContent).toBe('Updated to 0.1.7-enpoi.2.84')
    // Head shows only the current version without an arrow to itself.
    expect(document.querySelector('[data-dsh-update-versions]')?.textContent).toBe('0.1.7-enpoi.2.84')
    // Footer has only the Close button — no Update now, no Later, no Skip this version.
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.later'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.skip'] })).toBeNull()
    expect(screen.getAllByRole('button', { name: en['action.close'] }).length).toBeGreaterThan(0)
  })

  it('renders only a Close button when the dialog is open and the system is already up to date', () => {
    const upToDateStatus = {
      state: 'current' as const,
      current: { version: '0.1.7-enpoi.2.84', commit: 'def5678', channel: 'beta' },
      latest: { version: '0.1.7-enpoi.2.84', commit: 'def5678', releasedAt: '2026-10-18T00:00:00Z', notes: ['fix: current'] },
    }
    mount({ status: upToDateStatus, dialogOpen: true })
    expect(document.querySelector('[data-dsh-update-versions]')?.textContent).toBe('0.1.7-enpoi.2.84')
    expect(screen.queryByRole('button', { name: en['action.updateNow'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.later'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['action.skip'] })).toBeNull()
    expect(screen.getAllByRole('button', { name: en['action.close'] }).length).toBeGreaterThan(0)
  })

  it('disables the offer actions while a call is in flight and shows the action error', () => {
    mount({ status: availableStatus, dialogOpen: true, busy: true, actionError: 'an update is already running' })
    expect(screen.getByRole('button', { name: en['action.updateNow'] }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Action failed: an update is already running')).toBeTruthy()
  })

  it('renders nothing visible while closed and unloaded', () => {
    const { container } = mount()
    expect(container.textContent).toBe('')
  })
})

describe('UpdateIndicator toast', () => {
  it('announces a landed update once', () => {
    mount({ status: availableStatus, toastVersion: '0.1.7-enpoi.2.84' })
    expect(screen.getByRole('alert').textContent).toContain('Updated to 0.1.7-enpoi.2.84')
  })
})
