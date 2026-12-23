import { describe, expect, it, vi } from 'vitest'
import {
  WIZARD_COMPLETED_FIELD, WIZARD_STEPS, WIZARD_VERSION, WelcomeWizardStore, initialWizardState,
  defaultModelGroupWrite, helperStateFromOrchestration, intelligenceWriteOps, intelligenceWrites,
  providerDefaultOps, providerDefaultWrites, sandboxWrite, sandboxWriteOps,
  skippedSteps, skipWholeTour, wizardReducer,
  type WizardAnalysisView, type WizardScope, type WizardScopeSnapshot,
} from '../src/client/welcome-wizard.ts'
import { en, zh } from '../src/client/locales.ts'

describe('welcome wizard state machine', () => {
  it('advances with continue, marking the left step at its default', () => {
    const first = wizardReducer(initialWizardState(), { type: 'continue' })
    expect(first.step).toBe('security')
    expect(first.states.welcome).toBe('default')
  })

  it('marks explicit skips and never downgrades a configured step', () => {
    let state = wizardReducer(initialWizardState(), { type: 'configured' })
    state = wizardReducer(state, { type: 'skip' })
    expect(state.step).toBe('security')
    expect(state.states.welcome).toBe('configured')

    state = wizardReducer(state, { type: 'skip' })
    expect(state.states.security).toBe('skipped')
    expect(skippedSteps(state)).toEqual(['security'])
  })

  it('skips the whole tour from the welcome step: steps 2 to 7 skipped', () => {
    const state = skipWholeTour()
    expect(state.step).toBe('done')
    expect(skippedSteps(state)).toEqual(['security', 'provider', 'web', 'intelligence', 'tour', 'agents'])
  })

  it('inserts the web step after the provider step', () => {
    expect(WIZARD_STEPS).toEqual([
      'welcome', 'security', 'provider', 'web', 'intelligence', 'tour', 'agents', 'done',
    ])
    let state = initialWizardState()
    for (let i = 0; i < 3; i += 1) state = wizardReducer(state, { type: 'continue' })
    expect(state.step).toBe('web')
    expect(wizardReducer(state, { type: 'continue' }).step).toBe('intelligence')
  })

  it('marks an explicit skip of the web step for the Done page', () => {
    let state = initialWizardState()
    for (let i = 0; i < 3; i += 1) state = wizardReducer(state, { type: 'continue' })
    state = wizardReducer(state, { type: 'skip' })
    expect(state.step).toBe('intelligence')
    expect(state.states.web).toBe('skipped')
    expect(skippedSteps(state)).toEqual(['web'])
  })

  it('keeps the en and zh dictionaries in exact key parity', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('restarts to the initial state', () => {
    const dirty = wizardReducer(initialWizardState(), { type: 'skip' })
    expect(wizardReducer(dirty, { type: 'restart' })).toEqual(initialWizardState())
  })

  it('writes an accepted default as the group-only shape, with no pinned member', () => {
    expect(defaultModelGroupWrite('free')).toEqual({
      ns: 'agent-default-model',
      ops: [
        { op: 'set', path: ['provider'], value: '' },
        { op: 'set', path: ['model'], value: '' },
        { op: 'set', path: ['chain'], value: 'free' },
      ],
    })
  })

  it('writes the sandbox preset through the profile entry namespace', () => {
    expect(sandboxWrite('read-only')).toEqual({
      ns: 'permission',
      ops: [{ op: 'set', path: ['defaultPreset'], value: 'read-only' }],
    })
  })

  it('writes nothing when the Keeper is already on and only the seat is absent', () => {
    const stored = helperStateFromOrchestration({ personas: {} })
    expect(stored.keeper).toBe(true)
    expect(intelligenceWrites({ compaction: true, keeper: true, whiteboard: true }, stored)).toEqual([])
  })

  it('fills a missing keeper seat as free-group leaf writes when Keeper is turned on', () => {
    const stored = helperStateFromOrchestration({
      capabilities: { tools: { keeper: false } },
      parameters: { context: { keeper: { enabled: false } } },
      personas: {},
    })
    const writes = intelligenceWrites({ compaction: true, keeper: true, whiteboard: true }, stored)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.ns).toBe('enpoi-orchestration')
    expect(writes[0]?.ops).toEqual([
      { op: 'set', path: ['capabilities', 'tools', 'keeper'], value: true },
      { op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: true },
      { op: 'set', path: ['personas', 'keeper', 'provider'], value: '' },
      { op: 'set', path: ['personas', 'keeper', 'model'], value: '' },
      { op: 'set', path: ['personas', 'keeper', 'chain'], value: 'free' },
    ])
  })

  it('writes nothing when a re-run keeps every stored helper and switch', () => {
    const stored = helperStateFromOrchestration({
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: true } } },
      toolGroups: { groups: { board: { enabled: true } } },
      personas: {
        compaction: { provider: 'owner', model: 'paid', reasoningEffort: 'high' },
        keeper: { provider: '', model: '', chain: 'free' },
      },
    })
    expect(intelligenceWrites({ compaction: true, keeper: true, whiteboard: true }, stored)).toEqual([])
  })

  it('keeps the owner seats when helpers are on and writes only changed switches', () => {
    const stored = helperStateFromOrchestration({
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: true } } },
      toolGroups: { groups: { board: { enabled: true } } },
      personas: {
        compaction: { provider: 'owner', model: 'paid', reasoningEffort: 'high' },
        keeper: { provider: 'owner', model: 'owner-keeper' },
      },
    })
    const writes = intelligenceWrites({ compaction: true, keeper: false, whiteboard: true }, stored)
    const ops = writes.flatMap(write => write.ops)
    expect(ops).toEqual(expect.arrayContaining([
      { op: 'set', path: ['capabilities', 'tools', 'keeper'], value: false },
      { op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: false },
    ]))
    expect(ops.some(op => op.path[0] === 'personas')).toBe(false)
  })

  it('writes the canonical board group toggle when whiteboard is turned off', () => {
    const stored = helperStateFromOrchestration({
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: true } } },
      toolGroups: { groups: { board: { enabled: true } } },
      personas: { compaction: { provider: '', model: '', chain: 'free' }, keeper: { provider: '', model: '', chain: 'free' } },
    })
    const writes = intelligenceWrites({ compaction: true, keeper: true, whiteboard: false }, stored)
    expect(writes.flatMap(write => write.ops)).toEqual([
      { op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: false },
    ])
  })

  it('leaves both helper seats alone when only the summarizer and board toggles change', () => {
    const stored = helperStateFromOrchestration({ personas: {} })
    const writes = intelligenceWrites({ compaction: false, keeper: true, whiteboard: false }, stored)
    const ops = writes.flatMap(write => write.ops)
    expect(ops).toContainEqual({ op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: false })
    expect(ops).toContainEqual({ op: 'set', path: ['parameters', 'compaction', 'mode'], value: 'mechanical' })
    expect(ops.some(op => op.path[0] === 'personas')).toBe(false)
  })

  it('shows a mixed keeper state as on, writes nothing unchanged, and turns both off on an explicit off', () => {
    const partial = helperStateFromOrchestration({
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: false } } },
      personas: {
        compaction: { provider: '', model: '', chain: 'free' },
        keeper: { provider: 'owner', model: 'm' },
      },
    })
    expect(partial.keeper).toBe(true)
    expect(intelligenceWrites({ compaction: true, keeper: true, whiteboard: true }, partial)).toEqual([])
    expect(intelligenceWrites({ compaction: true, keeper: false, whiteboard: true }, partial).flatMap(w => w.ops))
      .toEqual([{ op: 'set', path: ['capabilities', 'tools', 'keeper'], value: false }])
    const reverse = helperStateFromOrchestration({
      capabilities: { tools: { keeper: false } },
      parameters: { context: { keeper: { enabled: true } } },
      personas: { keeper: { provider: 'owner', model: 'm' } },
    })
    expect(reverse.keeper).toBe(true)
    expect(intelligenceWrites({ compaction: true, keeper: true, whiteboard: true }, reverse)).toEqual([])
    expect(intelligenceWrites({ compaction: true, keeper: false, whiteboard: true }, reverse).flatMap(w => w.ops))
      .toEqual([{ op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: false }])
  })

  it('applies only explicitly changed choices against the fresh document as leaf writes', () => {
    const baseline = helperStateFromOrchestration({
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: true } } },
      toolGroups: { groups: { board: { enabled: true } } },
      personas: {},
    })
    const fresh = {
      capabilities: { tools: { keeper: true } },
      parameters: { context: { keeper: { enabled: true } } },
      toolGroups: { groups: { board: { enabled: true } } },
      personas: { keeper: { provider: 'owner', model: 'own', chain: '' } },
    }
    expect(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, baseline, fresh)).toEqual([])
    expect(intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: false }, baseline, fresh))
      .toEqual([{ op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: false }])
    const bothOff = helperStateFromOrchestration({
      capabilities: { tools: { keeper: false } },
      parameters: { context: { keeper: { enabled: false } } },
      personas: {},
    })
    const partialSeat = {
      capabilities: { tools: { keeper: false } },
      parameters: { context: { keeper: { enabled: false } } },
      personas: { keeper: { reasoningEffort: 'high' } },
    }
    const fill = intelligenceWriteOps({ compaction: true, keeper: true, whiteboard: true }, bothOff, partialSeat)
    expect(fill).toEqual([
      { op: 'set', path: ['capabilities', 'tools', 'keeper'], value: true },
      { op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: true },
      { op: 'set', path: ['personas', 'keeper', 'provider'], value: '' },
      { op: 'set', path: ['personas', 'keeper', 'model'], value: '' },
      { op: 'set', path: ['personas', 'keeper', 'chain'], value: 'free' },
    ])
  })

  it('plans sandbox and default-model writes against the fresh document only for explicit choices', () => {
    expect(sandboxWriteOps({ defaultPreset: 'danger-full-access' }, {
      mode: 'workspace-write', baseline: 'workspace-write', storedPresent: false,
    })).toEqual([])
    expect(sandboxWriteOps({ defaultPreset: 'read-only' }, {
      mode: 'danger-full-access', baseline: 'read-only', storedPresent: true,
    })).toEqual([{ op: 'set', path: ['defaultPreset'], value: 'danger-full-access' }])
    expect(providerDefaultOps({ provider: 'owner', model: 'own' }, { chain: 'free', baselineBlank: true })).toEqual([])
    expect(providerDefaultOps({}, { chain: 'free', baselineBlank: true }))
      .toEqual(defaultModelGroupWrite('free').ops)
    expect(providerDefaultOps({}, { chain: 'free', baselineBlank: false })).toEqual([])
  })

  it('writes parameters.compaction.mode for the summarizer switch, never the owner seat', () => {
    const mechanical = helperStateFromOrchestration({
      parameters: { compaction: { mode: 'mechanical' } },
      personas: {
        compaction: { provider: 'owner', model: 'paid' },
        keeper: { provider: '', model: '', chain: 'free' },
      },
    })
    expect(mechanical.compaction).toBe(false)
    expect(intelligenceWrites({ compaction: false, keeper: true, whiteboard: true }, mechanical)).toEqual([])
    expect(intelligenceWrites({ compaction: true, keeper: true, whiteboard: true }, mechanical).flatMap(w => w.ops))
      .toEqual([{ op: 'set', path: ['parameters', 'compaction', 'mode'], value: 'llm' }])
    const llm = helperStateFromOrchestration({
      parameters: { compaction: { mode: 'llm' } },
      personas: {
        compaction: { provider: 'owner', model: 'paid' },
        keeper: { provider: '', model: '', chain: 'free' },
      },
    })
    expect(intelligenceWrites({ compaction: false, keeper: true, whiteboard: true }, llm).flatMap(w => w.ops))
      .toEqual([{ op: 'set', path: ['parameters', 'compaction', 'mode'], value: 'mechanical' }])
  })

  it('accepts the shipped default only when no default is stored or it is blank', () => {
    expect(providerDefaultWrites(undefined, 'free').map(write => write.ops)).toEqual([defaultModelGroupWrite('free').ops])
    expect(providerDefaultWrites({}, 'free').map(write => write.ops)).toEqual([defaultModelGroupWrite('free').ops])
    expect(providerDefaultWrites({ provider: '', model: '', chain: 'free' }, 'free')).toEqual([])
    // A stored kilo + shipped-model row can be a deliberate single pick: keep it.
    expect(providerDefaultWrites({ provider: 'kilo', model: 'shipped:free' }, 'free')).toEqual([])
    expect(providerDefaultWrites({ provider: 'kilo', model: 'b:free', chain: 'free' }, 'free')).toEqual([])
  })
})

/** A scope whose answer the test controls. */
function scope(snapshot: WizardScopeSnapshot, set = vi.fn(async () => true)): WizardScope {
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set,
  }
}

/** Third constructor argument for specs that never reopen the wizard. */
const noRequest = (): void => {}

const idleAnalysis = {
  start: async () => ({ ok: true as const, value: { state: 'idle' as const, stage: '', stageIndex: 0, stageCount: 6, pct: 0 } }),
  status: async () => ({ ok: true as const, value: { state: 'idle' as const, stage: '', stageIndex: 0, stageCount: 6, pct: 0 } }),
}

describe('welcome wizard gating', () => {
  it('shows on a fresh document and hides once the marker version matches', async () => {
    const fresh = new WelcomeWizardStore(scope({ mode: 'host', status: 'ready', value: {} }), idleAnalysis, noRequest)
    await fresh.load()
    expect(fresh.store.getSnapshot().visible).toBe(true)

    const done = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: { [WIZARD_COMPLETED_FIELD]: WIZARD_VERSION } }),
      idleAnalysis,
      noRequest,
    )
    await done.load()
    expect(done.store.getSnapshot().completed).toBe(true)
    expect(done.store.getSnapshot().visible).toBe(false)
    fresh.dispose()
    done.dispose()
  })

  it('writes the completion marker and keeps the overlay on a refused write', async () => {
    const set = vi.fn(async () => false)
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: {} }, set),
      idleAnalysis,
      noRequest,
    )
    await store.load()
    await expect(store.finish()).resolves.toBe(false)
    expect(set).toHaveBeenCalledWith(WIZARD_COMPLETED_FIELD, WIZARD_VERSION)
    expect(store.store.getSnapshot().visible).toBe(true)
    expect(store.store.getSnapshot().error).toBe('the setup completion did not persist')
    store.dispose()
  })

  it('reopens after the marker when the Setup entry asks, raising the shell request', async () => {
    const requestOnboarding = vi.fn()
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: { [WIZARD_COMPLETED_FIELD]: WIZARD_VERSION } }),
      idleAnalysis,
      requestOnboarding,
    )
    await store.load()
    await store.reopen()
    expect(store.store.getSnapshot().reopened).toBe(true)
    expect(store.store.getSnapshot().visible).toBe(true)
    expect(store.store.getSnapshot().wizard.step).toBe('welcome')
    expect(requestOnboarding).toHaveBeenCalledOnce()
    store.close()
    expect(store.store.getSnapshot().visible).toBe(false)
    store.dispose()
  })

  it('refreshes the analysis on reopen, so a settled run from before the restart does not persist', async () => {
    const succeeded: WizardAnalysisView = { state: 'succeeded', stage: 'done', stageIndex: 8, stageCount: 8, pct: 100 }
    const status = vi.fn(async () => ({
      ok: true as const,
      value: { state: 'idle' as const, stage: '', stageIndex: 0, stageCount: 8, pct: 0 },
    }))
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: {} }),
      { start: async () => ({ ok: true as const, value: succeeded }), status },
      noRequest,
    )
    await store.load()
    await store.startAnalysis()
    expect(store.store.getSnapshot().analysis?.state).toBe('succeeded')
    // A reject (or a host restart) settles the runner at idle: the reopened
    // step must offer Investigate and Skip again, not a Continue over a run
    // that no longer exists.
    await store.reopen()
    expect(status).toHaveBeenCalledTimes(1)
    expect(store.store.getSnapshot().analysis).toBeNull()
    store.dispose()
  })

  it('adopts a live host run view on reopen', async () => {
    const running: WizardAnalysisView = { state: 'running', stage: 'machine', stageIndex: 0, stageCount: 8, pct: 0 }
    const status = vi.fn(async () => ({ ok: true as const, value: running }))
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: {} }),
      { start: async () => ({ ok: true as const, value: running }), status },
      noRequest,
    )
    await store.load()
    await store.reopen()
    expect(store.store.getSnapshot().analysis).toMatchObject({ state: 'running', stage: 'machine' })
    store.dispose()
  })

  it('clears a stale analysis when the reopen status read fails', async () => {
    const succeeded: WizardAnalysisView = { state: 'succeeded', stage: 'done', stageIndex: 8, stageCount: 8, pct: 100 }
    const status = vi.fn(async () => ({ ok: false as const, message: 'offline' }))
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: {} }),
      { start: async () => ({ ok: true as const, value: succeeded }), status },
      noRequest,
    )
    await store.load()
    await store.startAnalysis()
    await store.reopen()
    expect(store.store.getSnapshot().analysis).toBeNull()
    store.dispose()
  })

  it('clears the analysis when a poll finds the host settled at idle', async () => {
    const running: WizardAnalysisView = { state: 'running', stage: 'machine', stageIndex: 0, stageCount: 8, pct: 0 }
    const status = vi.fn(async () => ({
      ok: true as const,
      value: { state: 'idle' as const, stage: '', stageIndex: 0, stageCount: 8, pct: 0 },
    }))
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: {} }),
      { start: async () => ({ ok: true as const, value: running }), status },
      noRequest,
    )
    vi.useFakeTimers()
    try {
      await store.load()
      await store.startAnalysis()
      expect(store.store.getSnapshot().analysis?.state).toBe('running')
      // A host restart mid-run: the next poll reads idle, so the step must
      // fall back to the offer instead of painting the idle view as a failure.
      await vi.advanceTimersByTimeAsync(300)
      expect(store.store.getSnapshot().analysis).toBeNull()
      expect(status).toHaveBeenCalledTimes(1)
    } finally {
      store.dispose()
      vi.useRealTimers()
    }
  })

  it('treats the previous wizard version as an unfinished flow', async () => {
    const store = new WelcomeWizardStore(
      scope({ mode: 'host', status: 'ready', value: { [WIZARD_COMPLETED_FIELD]: '2026-09-28.1' } }),
      idleAnalysis,
      noRequest,
    )
    await store.load()
    expect(store.store.getSnapshot().completed).toBe(false)
    expect(store.store.getSnapshot().visible).toBe(true)
    store.dispose()
  })

  it('keeps a pending-restart notice across steps and clears it on replay', async () => {
    const store = new WelcomeWizardStore(scope({ mode: 'host', status: 'ready', value: {} }), idleAnalysis, noRequest)
    await store.load()
    store.notePendingRestart('restart to load web-search-brave')
    expect(store.store.getSnapshot().pendingRestart).toBe('restart to load web-search-brave')
    store.dispatch({ type: 'continue' })
    expect(store.store.getSnapshot().pendingRestart).toBe('restart to load web-search-brave')
    store.dispatch({ type: 'restart' })
    expect(store.store.getSnapshot().pendingRestart).toBeNull()
    store.dispose()
  })

  it('clears a pending-restart notice when the setup reopens for a fresh walk', async () => {
    const store = new WelcomeWizardStore(scope({ mode: 'host', status: 'ready', value: {} }), idleAnalysis, noRequest)
    await store.load()
    store.notePendingRestart('restart to load web-search-brave')
    await store.reopen()
    expect(store.store.getSnapshot().pendingRestart).toBeNull()
    store.dispose()
  })

  it('keeps a refused step write on its own step and clears it on navigation', async () => {
    const store = new WelcomeWizardStore(scope({ mode: 'host', status: 'ready', value: {} }), idleAnalysis, noRequest)
    await store.load()
    store.dispatch({ type: 'continue' })
    store.noteWriteFailure('security', 'refused')
    expect(store.store.getSnapshot().writeFailure).toEqual({ step: 'security', message: 'refused' })

    store.dispatch({ type: 'goto', step: 'provider' })
    expect(store.store.getSnapshot().writeFailure).toBeNull()
    store.dispose()
  })

  it('treats an unmounted settings namespace as no overlay, never as a block', async () => {
    const store = new WelcomeWizardStore(scope({ mode: 'host', status: 'unavailable' }), idleAnalysis, noRequest)
    await store.load()
    expect(store.store.getSnapshot().visible).toBe(false)
    expect(store.store.getSnapshot().status).toBe('error')
    store.dispose()
  })

  it('treats a memory scope as a first run and resolves load immediately', async () => {
    const store = new WelcomeWizardStore(scope({ mode: 'memory', status: 'ready' }), idleAnalysis, noRequest)
    await store.load()
    expect(store.store.getSnapshot().visible).toBe(true)
    store.dispose()
  })

  it('resolves load only after the marker scope leaves its loading state', async () => {
    const snapshot: WizardScopeSnapshot = { mode: 'host', status: 'loading' }
    const listeners = new Set<() => void>()
    const loading: WizardScope = {
      getSnapshot: () => snapshot,
      subscribe: (next) => { listeners.add(next); return () => { listeners.delete(next) } },
      set: async () => true,
    }
    const store = new WelcomeWizardStore(loading, idleAnalysis, noRequest)
    let settled = false
    const pending = store.load().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    snapshot.status = 'ready'
    snapshot.value = {}
    for (const listener of [...listeners]) listener()
    await pending
    expect(store.store.getSnapshot().visible).toBe(true)
    store.dispose()
  })
})
