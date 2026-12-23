/**
 * First-run welcome wizard state: the eight steps of the approved flow, the
 * real settings writes each configured step offers, and the durable
 * `onboardingCompleted` marker that shows the wizard once. The state machine
 * is pure; the store adds the settings scope, the reopen entry, and the
 * background system-analysis poll.
 * @module ui-settings-models/welcome-wizard
 */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { WELCOME_NOTICE_SETTINGS_NAMESPACE } from '../onboarding-copy.ts'

/** One settings scope answer, as the wizard reads it. */
export interface WizardScopeSnapshot {
  mode: 'host' | 'memory'
  status: 'loading' | 'ready' | 'unavailable'
  value?: Record<string, unknown> | undefined
}

/** The settings scope the wizard follows; `ctx.configForms.get(...)` satisfies this. */
export interface WizardScope {
  getSnapshot: () => WizardScopeSnapshot
  subscribe: (listener: () => void) => () => void
  set: (field: string, value: unknown) => Promise<boolean | void>
}

/** Bump only when the first-run flow changes materially; the marker is compared for exact equality. */
export const WIZARD_VERSION = '2026-10-03.1'

/** Settings namespace holding the completion marker. */
export const WIZARD_SETTINGS_NAMESPACE = WELCOME_NOTICE_SETTINGS_NAMESPACE

/** Field storing the version of the setup flow this installation completed. */
export const WIZARD_COMPLETED_FIELD = 'onboardingCompleted'

/**
 * Route id and fallback group the default-route facts name. The shipped
 * first-run route is resolved through the generated provider catalog, never
 * pinned into a helper seat: a background seat names only the shipped free
 * group, so the runtime's group resolver decides the live member.
 */
export const WIZARD_FREE_PROVIDER = 'kilo'
export const WIZARD_FREE_MODEL = 'baidu/ernie-5.5-flash-preview:free'
export const WIZARD_FREE_CHAIN = 'free'

/** The eight steps, in order. */
export const WIZARD_STEPS = ['welcome', 'security', 'provider', 'web', 'intelligence', 'tour', 'agents', 'done'] as const

/** One step identity. */
export type WizardStepId = typeof WIZARD_STEPS[number]

/**
 * Per-step outcome: configured holds a real change, default is a forward pass
 * that kept the shipped default, skipped is an explicit skip (the only state
 * the Done page lists).
 */
export type WizardStepState = 'default' | 'configured' | 'skipped'

/** Sandbox presets the security step writes. */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Background-helper choices the intelligence step writes. */
export interface IntelligenceChoice {
  compaction: boolean
  keeper: boolean
  whiteboard: boolean
}

/** One real settings write a step performs. */
export interface WizardWrite {
  ns: string
  ops: SettingsPathOpView[]
}

/** Wizard navigation and completion. */
export interface WizardState {
  step: WizardStepId
  states: Record<WizardStepId, WizardStepState>
}

/** Actions the wizard view dispatches. */
export type WizardAction =
  | { type: 'goto'; step: WizardStepId }
  | { type: 'continue' }
  | { type: 'skip' }
  | { type: 'skip-tour' }
  | { type: 'configured' }
  | { type: 'restart' }

/**
 * The settings write the provider step performs when the user accepts the
 * shipped default: the stored default is group-only (`provider: '', model:
 * '', chain: '<id>'`), so the group decides the live member and no member is
 * pinned into the seat row.
 * @param chain - the default model group id.
 * @returns the path operations against `agent-default-model`.
 */
export function defaultModelGroupWrite(chain: string): WizardWrite {
  return {
    ns: 'agent-default-model',
    ops: [
      { op: 'set', path: ['provider'], value: '' },
      { op: 'set', path: ['model'], value: '' },
      { op: 'set', path: ['chain'], value: chain },
    ],
  }
}

/** The settings write the security step performs for one sandbox preset.
 * The namespace is the profile entry id (`permission` in the base bundle),
 * never the package name `@deepseek-ai/dsh-permission-presets`. */
export function sandboxWrite(mode: SandboxMode): WizardWrite {
  return { ns: 'permission', ops: [{ op: 'set', path: ['defaultPreset'], value: mode }] }
}

/** Stored background-helper state read from the `enpoi-orchestration` document. */
export interface StoredHelperState {
  readonly compaction: boolean
  readonly keeper: boolean
  readonly whiteboard: boolean
  readonly compactionSeatPresent: boolean
  readonly keeperSeatPresent: boolean
  /** Effective legacy keeper switch (`capabilities.tools.keeper`, default true). */
  readonly toolsKeeper: boolean
  /** Effective v2 fold-keeper switch (`parameters.context.keeper.enabled`, default true). */
  readonly contextKeeperEnabled: boolean
  /** Effective board group toggle (`toolGroups.groups.board.enabled`, legacy alias read, default true). */
  readonly boardEnabled: boolean
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function hasSeatAssignment(value: unknown): boolean {
  const seat = recordOf(value)
  if (seat === undefined) return false
  const filled = (field: unknown): boolean => typeof field === 'string' && field !== ''
  return (filled(seat['provider']) && filled(seat['model'])) || filled(seat['chain'])
}

function boardGroupEnabled(doc: Record<string, unknown> | undefined): boolean {
  const groups = recordOf(recordOf(doc?.['toolGroups'])?.['groups'])
  const board = recordOf(groups?.['board'])
  const legacy = recordOf(groups?.['whiteboard'])
  if (board !== undefined) {
    if (typeof board['enabled'] === 'boolean') return board['enabled']
    return true
  }
  if (legacy !== undefined && typeof legacy['enabled'] === 'boolean') return legacy['enabled']
  return true
}

/** Stored sandbox preset in one `permission` namespace value, if present. */
export function permissionPresetOf(value: unknown): string | undefined {
  const preset = recordOf(value)?.['defaultPreset']
  return typeof preset === 'string' && preset !== '' ? preset : undefined
}

/**
 * The security step's choice, with the control value loaded when the guide
 * opened and whether the stored document carried a preset at that moment.
 */
export interface SandboxChoice {
  readonly mode: SandboxMode
  readonly baseline: SandboxMode
  readonly storedPresent: boolean
}

/**
 * Plan the security step against the latest `permission` namespace value.
 * Only an explicit change (or filling a truly absent fresh default when none
 * was stored at load) writes; a concurrent pick elsewhere is never replaced
 * by an untouched step, and the write is one leaf `defaultPreset` op.
 * @param freshValue - the fresh `permission` namespace value.
 * @param choice - the user's control value and the loaded baseline.
 * @returns the leaf operations to apply (empty for no change).
 */
export function sandboxWriteOps(freshValue: unknown, choice: SandboxChoice): SettingsPathOpView[] {
  const fresh = permissionPresetOf(freshValue)
  const changed = choice.mode !== choice.baseline
  if (!changed) {
    if (choice.storedPresent) return []
    if (fresh !== undefined) return []
  } else if (fresh === choice.mode) {
    return []
  }
  return [{ op: 'set', path: ['defaultPreset'], value: choice.mode }]
}

/**
 * Read the background-helper switches and seat presence from the stored
 * orchestration document. The summarizer switch is `parameters.compaction.mode`
 * (`llm` default / `mechanical` = no summarizer model call); Keeper is shown on
 * when either implementation's switch is on (`capabilities.tools.keeper` for
 * the legacy plugin, `parameters.context.keeper.enabled` for the v2 fold); the
 * board group is on unless disabled. Missing values use the shipped defaults
 * (all on).
 * @param value - the `enpoi-orchestration` settings value, or undefined.
 * @returns effective stored helper state.
 */
export function helperStateFromOrchestration(value: unknown): StoredHelperState {
  const doc = recordOf(value)
  const tools = recordOf(recordOf(doc?.['capabilities'])?.['tools'])
  const compaction = recordOf(recordOf(doc?.['parameters'])?.['compaction'])
  const contextKeeper = recordOf(recordOf(recordOf(doc?.['parameters'])?.['context'])?.['keeper'])
  const personas = recordOf(doc?.['personas'])
  const compactionSeatPresent = hasSeatAssignment(personas?.['compaction'])
  const keeperSeatPresent = hasSeatAssignment(personas?.['keeper'])
  const toolsKeeper = tools?.['keeper'] !== false
  const contextKeeperEnabled = contextKeeper?.['enabled'] !== false
  const boardEnabled = boardGroupEnabled(doc)
  return {
    compaction: compaction?.['mode'] !== 'mechanical',
    keeper: toolsKeeper || contextKeeperEnabled,
    whiteboard: boardEnabled,
    compactionSeatPresent,
    keeperSeatPresent,
    toolsKeeper,
    contextKeeperEnabled,
    boardEnabled,
  }
}

/** Leaf ops that fill the default Free-group Keeper seat, preserving siblings. */
function keeperSeatFillOps(freshValue: unknown): SettingsPathOpView[] {
  const seat = recordOf(recordOf(recordOf(freshValue)?.['personas'])?.['keeper'])
  const ops: SettingsPathOpView[] = []
  for (const field of ['provider', 'model', 'chain'] as const) {
    const value = field === 'chain' ? WIZARD_FREE_CHAIN : ''
    if (seat?.[field] !== value) {
      ops.push({ op: 'set', path: ['personas', 'keeper', field], value })
    }
  }
  return ops
}

/**
 * Plan the background-helper step against the latest `enpoi-orchestration`
 * document. Only choices whose value differs from the loaded baseline are
 * applied, and each is written as a leaf only when the fresh document still
 * differs. An unchanged Keeper never fills a missing seat (an absent seat
 * already resolves the Free group); an explicit Keeper on fills a missing seat
 * with leaf writes that preserve sibling fields.
 * @param choice - which helpers stay on.
 * @param baseline - helper state loaded when the guide opened.
 * @param freshValue - the fresh `enpoi-orchestration` document value; when
 * omitted, the baseline is treated as the fresh document.
 * @returns the path operations in application order.
 */
export function intelligenceWriteOps(
  choice: IntelligenceChoice,
  baseline: StoredHelperState = helperStateFromOrchestration(undefined),
  /* v8 ignore next -- arity distinguishes a fresh document from baseline-only calls */
  ...freshArgs: [freshValue?: unknown]
): SettingsPathOpView[] {
  const hasFresh = freshArgs.length > 0
  const freshValue = freshArgs[0]
  const fresh = hasFresh ? helperStateFromOrchestration(freshValue) : baseline
  const ops: SettingsPathOpView[] = []
  if (choice.compaction !== baseline.compaction && fresh.compaction !== choice.compaction) {
    ops.push({ op: 'set', path: ['parameters', 'compaction', 'mode'], value: choice.compaction ? 'llm' : 'mechanical' })
  }
  if (choice.keeper !== baseline.keeper) {
    if (fresh.toolsKeeper !== choice.keeper) {
      ops.push({ op: 'set', path: ['capabilities', 'tools', 'keeper'], value: choice.keeper })
    }
    if (fresh.contextKeeperEnabled !== choice.keeper) {
      ops.push({ op: 'set', path: ['parameters', 'context', 'keeper', 'enabled'], value: choice.keeper })
    }
    if (choice.keeper && !fresh.keeperSeatPresent) {
      ops.push(...keeperSeatFillOps(hasFresh ? freshValue : undefined))
    }
  }
  if (choice.whiteboard !== baseline.whiteboard && fresh.whiteboard !== choice.whiteboard) {
    ops.push({ op: 'set', path: ['toolGroups', 'groups', 'board', 'enabled'], value: choice.whiteboard })
  }
  return ops
}

/**
 * The settings writes the intelligence step performs, writing only what the
 * user changed against the latest document. Unchanged toggles never normalize
 * the owner's other switch. The summarizer writes only
 * `parameters.compaction.mode` (`llm` / `mechanical`) and never touches the
 * owner's `personas.compaction` seat; Keeper off writes each of its switches
 * that differs; whiteboard off writes the canonical board group toggle.
 * @param choice - which helpers stay on.
 * @param stored - stored helper state to diff against (defaults: nothing stored).
 * @param freshValue - the fresh orchestration document value, when available.
 * @returns the non-empty writes in application order.
 */
export function intelligenceWrites(
  choice: IntelligenceChoice,
  stored: StoredHelperState = helperStateFromOrchestration(undefined),
  ...freshArgs: [freshValue?: unknown]
): WizardWrite[] {
  const ops = intelligenceWriteOps(choice, stored, ...freshArgs)
  return ops.length === 0 ? [] : [{ ns: 'enpoi-orchestration', ops }]
}

/** The provider default-model choice: the loaded baseline decides whether the guide is filling a blank row. */
export interface ProviderDefaultChoice {
  readonly chain: string
  /** True when the stored `agent-default-model` row was missing or wholly blank at load. */
  readonly baselineBlank: boolean
}

/**
 * Plan the default-model write against the latest `agent-default-model` value.
 * A guide that opened on a stored route never rewrites it even if it vanished;
 * a guide that opened on a blank row fills only when the fresh row is still
 * missing or wholly blank, using the group-only leaf shape.
 * @param freshValue - the fresh `agent-default-model` namespace value.
 * @param choice - the chain and whether the loaded baseline was blank.
 * @returns the leaf operations to apply (empty for no change).
 */
export function providerDefaultOps(freshValue: unknown, choice: ProviderDefaultChoice): SettingsPathOpView[] {
  if (!choice.baselineBlank) return []
  return providerDefaultWrites(freshValue, choice.chain)[0]?.ops ?? []
}

/**
 * The default-model writes the provider step performs when the user accepts
 * the shipped default. A stored default route (including a deliberate single
 * model, even the shipped one) is kept exactly as stored; only a missing or
 * wholly blank default row is filled with the group-only shape.
 * @param stored - the stored `agent-default-model` value, if any.
 * @param chain - the default model group id.
 * @returns the write list (empty when nothing should change).
 */
export function providerDefaultWrites(stored: unknown, chain: string): WizardWrite[] {
  if (chain === '') return []
  const row = recordOf(stored)
  const filled = (field: unknown): boolean => typeof field === 'string' && field !== ''
  if (row !== undefined && (filled(row['provider']) || filled(row['model']) || filled(row['chain']))) {
    return []
  }
  return [defaultModelGroupWrite(chain)]
}

/** Fresh wizard state: the welcome step, every later step at its default. */
export function initialWizardState(): WizardState {
  return {
    step: 'welcome',
    states: Object.fromEntries(WIZARD_STEPS.map(id => [id, 'default'])) as Record<WizardStepId, WizardStepState>,
  }
}

/** The step after one identity, or the same step at the end. */
function nextStep(step: WizardStepId): WizardStepId {
  const index = WIZARD_STEPS.indexOf(step)
  return WIZARD_STEPS[Math.min(index + 1, WIZARD_STEPS.length - 1)] ?? 'done'
}

/**
 * Apply one navigation action.
 * @param state - current wizard state.
 * @param action - the dispatched action.
 * @returns the next state; inputs are never mutated.
 */
export function wizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case 'goto':
      return { ...state, step: action.step }
    case 'continue':
      return {
        step: nextStep(state.step),
        states: { ...state.states, [state.step]: state.states[state.step] === 'configured' ? 'configured' : 'default' },
      }
    case 'skip':
      return {
        step: nextStep(state.step),
        states: { ...state.states, [state.step]: state.states[state.step] === 'configured' ? 'configured' : 'skipped' },
      }
    case 'skip-tour': {
      const states = { ...state.states, tour: 'skipped' as const }
      return { step: 'agents', states }
    }
    case 'configured':
      return { ...state, states: { ...state.states, [state.step]: 'configured' } }
    case 'restart':
      return initialWizardState()
    /* v8 ignore next -- closed union; every action is handled above */
    default:
      return state
  }
}

/** The steps an explicit skip marked, in order, for the Done page. */
export function skippedSteps(state: WizardState): WizardStepId[] {
  return WIZARD_STEPS.filter(id => state.states[id] === 'skipped' && id !== 'done')
}

/**
 * The whole-tour skip: steps 2 to 7 are skipped, nothing else changes.
 * @returns state at the Done step with the skipped range recorded.
 */
export function skipWholeTour(): WizardState {
  const state = initialWizardState()
  return {
    step: 'done',
    states: {
      ...state.states,
      security: 'skipped', provider: 'skipped', web: 'skipped',
      intelligence: 'skipped', tour: 'skipped', agents: 'skipped',
    },
  }
}

/** One analysis run as the wizard dock renders it. */
export interface WizardAnalysisView {
  state: 'idle' | 'running' | 'succeeded' | 'failed'
  stage: string
  stageIndex: number
  stageCount: number
  pct: number
  error?: string
}

/** One RPC outcome at the wizard's own wire boundary. */
export type WizardRpcResult<T> = { ok: true; value: T } | { ok: false; message: string }

/** The host calls the wizard makes. */
export interface WizardAnalysisApi {
  start: () => Promise<WizardRpcResult<WizardAnalysisView>>
  status: () => Promise<WizardRpcResult<WizardAnalysisView>>
}

/** One step's refused settings write: the step that caused it and the Host's diagnostic. */
export interface WizardWriteFailure {
  /** The step whose write was refused; the note renders only while that step is current. */
  step: WizardStepId
  message: string
}

/** Snapshot rendered by the wizard overlay. */
export interface WelcomeWizardState {
  status: 'idle' | 'loading' | 'ready' | 'saving' | 'error'
  error: string | null
  /**
   * The last step write the Host refused, shown on its own step and cleared by
   * the next navigation; a failure on one step never surfaces on another.
   */
  writeFailure: WizardWriteFailure | null
  /**
   * A web-setup apply the Host accepted but can only reconcile after a restart,
   * carrying the Host's own diagnostic. It is not a step-scoped error: the line
   * travels with every later step until the wizard closes or reopens, because
   * the capability stays latent until the process restarts.
   */
  pendingRestart: string | null
  /** Durable or process-local completion of the setup flow. */
  completed: boolean
  /** Process-local reopen from the Setup entry; overrides completion. */
  reopened: boolean
  /** Whether the overlay is on screen. */
  visible: boolean
  /** Step machine state. */
  wizard: WizardState
  /** Background analysis run, when one was started. */
  analysis: WizardAnalysisView | null
}

/** How often the wizard polls a running analysis. The host scan can settle in
 * under a second, so the poll is fast enough to render its live stages. */
const ANALYSIS_POLL_MS = 300

/* v8 ignore next 3 -- closed-union default only defends future source widening */
function assertNever(_value: never): never {
  throw new Error('unexpected wizard settings status')
}

/** Coordinates the wizard's settings scope, navigation, and analysis poll. */
export class WelcomeWizardStore {
  /** uSES-safe state source the overlay and Setup section render from. */
  readonly store: SnapshotStore<WelcomeWizardState> = createSnapshotStore<WelcomeWizardState>({
    status: 'idle',
    error: null,
    writeFailure: null,
    pendingRestart: null,
    completed: false,
    reopened: false,
    visible: false,
    wizard: initialWizardState(),
    analysis: null,
  })

  private localCompleted = false
  private saving = false
  private following: (() => void) | undefined
  private poll: ReturnType<typeof setInterval> | undefined

  /**
   * @param scope - the settings namespace carrying the completion marker.
   * @param analysis - the host analysis calls.
   * @param requestOnboarding - raise the shell's explicit onboarding request,
   * which mounts this wizard through the coordinator whatever the session.
   */
  constructor(
    private readonly scope: WizardScope,
    private readonly analysis: WizardAnalysisApi,
    private readonly requestOnboarding: () => void,
  ) {}

  /**
   * Begin following the bound scope (idempotent) and publish its current
   * answer, resolving only once the completion marker is known: a boot-time
   * reader must never mistake a loading scope for a machine in first run.
   * @returns settlement after the marker scope left its loading state.
   */
  async load(): Promise<void> {
    this.following ??= this.scope.subscribe(() => { this.derive() })
    this.derive()
    const snapshot = this.scope.getSnapshot()
    if (snapshot.mode === 'memory' || snapshot.status !== 'loading') return
    await new Promise<void>((resolve) => {
      let off: () => void = () => {}
      const settle = (): void => {
        if (this.scope.getSnapshot().status === 'loading') return
        off()
        resolve()
      }
      off = this.scope.subscribe(settle)
      settle()
    })
  }

  /**
   * Apply one navigation action.
   * @param action - the action to dispatch.
   */
  dispatch(action: WizardAction): void {
    this.store.update((state) => {
      state.wizard = wizardReducer(state.wizard, action)
      // A step-local write note never survives leaving its step.
      if (action.type !== 'configured') state.writeFailure = null
      // Replay starts a fresh flow: a restart notice from the previous run is
      // no longer true of the state the user is now walking.
      if (action.type === 'restart') state.pendingRestart = null
    })
  }

  /** Skip the whole tour from the welcome step: every later step is marked skipped. */
  skipWholeTour(): void {
    this.store.update((state) => {
      state.wizard = skipWholeTour()
      state.writeFailure = null
    })
  }

  /**
   * Record a step write the Host refused as a note on the step that caused it.
   * The step transition already happened, so the note renders only while that
   * step is current and is cleared by the next navigation.
   * @param step - the step whose write was refused.
   * @param message - the Host's refusal diagnostic.
   */
  noteWriteFailure(step: WizardStepId, message: string): void {
    this.store.update((state) => { state.writeFailure = { step, message } })
  }

  /**
   * Record a web-setup apply that only takes effect after a process restart.
   * @param message - the Host's restart diagnostic, shown beside the notice.
   */
  notePendingRestart(message: string): void {
    this.store.update((state) => { state.pendingRestart = message })
  }

  /**
   * Reopen the wizard from the Setup entry, whatever the marker says. The
   * shell's onboarding request is raised too, so the coordinator mounts the
   * wizard immediately even with a retained conversation. The host runner is
   * process-local, so the wizard then refreshes its analysis from the host: a
   * run left over from before a restart (or rejected while this store kept a
   * settled view) must not leave the agents step at a Continue with no way to
   * start.
   * @returns settlement after the host analysis status was applied.
   */
  async reopen(): Promise<void> {
    this.store.update((state) => {
      state.reopened = true
      state.wizard = initialWizardState()
      state.writeFailure = null
      state.pendingRestart = null
      state.visible = true
    })
    this.requestOnboarding()
    await this.refreshAnalysis()
  }

  /** Close the overlay without completing; the next first run shows it again. */
  close(): void {
    this.store.update((state) => {
      state.reopened = false
      state.visible = state.status === 'ready' && !state.completed
    })
  }

  /**
   * Persist completion, or advance only this process for a remote browser. The
   * overlay stays visible when the write did not stick, so the error is seen.
   * @returns true when the selected persistence mode holds the completion.
   */
  async finish(): Promise<boolean> {
    if (this.scope.getSnapshot().mode === 'memory') {
      this.localCompleted = true
      this.derive()
      return true
    }
    this.saving = true
    this.store.update((state) => { state.status = 'saving'; state.error = null })
    try {
      await this.scope.set(WIZARD_COMPLETED_FIELD, WIZARD_VERSION)
    } finally {
      this.saving = false
    }
    this.derive()
    const { completed } = this.store.getSnapshot()
    if (!completed) {
      this.store.update((state) => {
        state.status = 'error'
        state.error = 'the setup completion did not persist'
      })
    }
    return completed
  }

  /** Start the background system analysis, or adopt the run already in flight. */
  async startAnalysis(): Promise<void> {
    const started = await this.analysis.start()
    if (!started.ok) {
      this.store.update((state) => { state.analysis = { state: 'failed', stage: '', stageIndex: 0, stageCount: 0, pct: 0, error: started.message } })
      return
    }
    this.store.update((state) => { state.analysis = started.value })
    if (started.value.state === 'running') this.followAnalysis()
  }

  /** Stop following the scope and any analysis poll. */
  dispose(): void {
    this.following?.()
    this.following = undefined
    if (this.poll !== undefined) clearInterval(this.poll)
    this.poll = undefined
  }

  /**
   * Read the host's analysis view after a reopen. An idle host means no run
   * exists in this process, so the step returns to its offer; a failed read
   * makes no claim either, rather than keeping a stale settled view that
   * cannot be started again.
   */
  private async refreshAnalysis(): Promise<void> {
    const result = await this.analysis.status()
    if (!result.ok) {
      this.store.update((state) => { state.analysis = null })
      return
    }
    this.store.update((state) => {
      state.analysis = result.value.state === 'idle' ? null : result.value
    })
  }

  private followAnalysis(): void {
    if (this.poll !== undefined) return
    this.poll = setInterval(() => {
      void this.analysis.status().then((result) => {
        if (!result.ok) return
        // A host restart mid-run settles at idle: the step falls back to the
        // offer instead of painting the idle view as a failure.
        this.store.update((state) => {
          state.analysis = result.value.state === 'idle' ? null : result.value
        })
        if (result.value.state !== 'running' && this.poll !== undefined) {
          clearInterval(this.poll)
          this.poll = undefined
        }
      })
    }, ANALYSIS_POLL_MS)
  }

  private derive(): void {
    if (this.saving) return
    const scope = this.scope.getSnapshot()
    if (scope.mode === 'memory') {
      this.store.update((state) => {
        state.status = 'ready'
        state.completed = this.localCompleted
        state.error = null
        state.visible = state.reopened || !state.completed
      })
      return
    }
    switch (scope.status) {
      case 'loading':
        this.store.update((state) => { state.status = 'loading'; state.error = null })
        return
      case 'unavailable':
        this.store.update((state) => {
          state.status = 'error'
          state.completed = false
          state.visible = false
          state.error = 'the setup settings are unavailable'
        })
        return
      case 'ready': {
        const completed = scope.value?.[WIZARD_COMPLETED_FIELD] === WIZARD_VERSION
        this.store.update((state) => {
          state.status = 'ready'
          state.completed = completed
          state.error = null
          state.visible = state.reopened || !completed
        })
        return
      }
      /* v8 ignore next -- every current settings scope status is handled above */
      default: return assertNever(scope.status)
    }
  }
}
