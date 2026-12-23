/**
 * First-run welcome overlay: the approved eight-step flow rendered over the
 * real application. Steps read real state (the provider directory, the
 * analysis run) and write real settings through the Models operations; any
 * step can be skipped and the harness stays usable. The overlay shows once,
 * gated by `onboardingCompleted`, and the Setup settings section reopens it.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ModelsSettingsState, ModelsSettingsStore, ModelsWire } from './store.ts'
import { protocolChoices, providerKeyConfigured } from './store.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import { AddProviderModal } from './AddProviderModal.tsx'
import { WelcomeWebStep } from './WelcomeWebStep.tsx'
import { deriveDefaultRoute, type DefaultRouteFacts } from './default-route.ts'
import { parseWebSearchPlanOverrides } from './web-search-plans.ts'
import { ORCHESTRATION_NS, getModelGroupsSnapshot, refreshModelGroups, subscribeModelGroups } from './model-groups.ts'
import { applyFenced, fencedFailureText } from './fenced-mutate.ts'
import {
  WIZARD_FREE_CHAIN, WIZARD_FREE_PROVIDER, WIZARD_STEPS, helperStateFromOrchestration,
  intelligenceWriteOps, providerDefaultOps, providerDefaultWrites, sandboxWriteOps, skippedSteps,
  type IntelligenceChoice, type SandboxMode, type StoredHelperState, type WizardStepId,
} from './welcome-wizard.ts'
import type { WelcomeWizardState, WelcomeWizardStore } from './welcome-wizard.ts'
import type { en } from './locales.ts'
import styles from './WelcomeWizard.module.css'

/** Registration-side dependencies of {@link WelcomeWizard}. */
export interface WelcomeWizardInjected {
  hooks: {
    /** Wizard state machine, gating, and analysis progress. */
    wizard: SnapshotStore<WelcomeWizardState>
    /** Shared Models-page join state (the real provider catalogue). */
    models: SnapshotStore<ModelsSettingsState>
  }
  /** Wizard controller. */
  store: WelcomeWizardStore
  /** Shared Models-page join controller. */
  modelsController: ModelsSettingsStore
  /** Real settings and discovery operations. */
  operations: ModelsOperations
  /** The Models wire faces the embedded Add Provider modal calls. */
  api: ModelsWire
  /** Settings schema and immutable path callbacks. */
  schema: SettingsSchemaOperations
  /** Feature copy. */
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
}

/** Overlay owner props plus this feature's injected dependencies. */
export type WelcomeWizardProps = PropsRuntime<'settings.onboarding'> & InjectFace<WelcomeWizardInjected>

/**
 * The five tour stops: label key, body key, the real surface selector, and
 * where the tip reads relative to the spotlighted surface.
 */
const TOUR_STOPS = [
  { titleKey: 'wizTourStopSidebar', body: 'wizTourStopSidebarBody', target: '[data-dsh-tour="rightbar"]', place: 'left' },
  { titleKey: 'wizTourStopSettings', body: 'wizTourStopSettingsBody', target: '[data-dsh-tour="settings"]', place: 'right' },
  { titleKey: 'wizTourStopPlugins', body: 'wizTourStopPluginsBody', target: '[data-dsh-tour="plugins"]', place: 'right' },
  { titleKey: 'wizTourStopComposer', body: 'wizTourStopComposerBody', target: '[data-dsh-tour="composer"]', place: 'top' },
  { titleKey: 'wizTourStopContext', body: 'wizTourStopContextBody', target: '[data-dsh-tour="context"]', place: 'right' },
] as const

/** One viewport rectangle the spotlight and tip position from. */
interface TourRect {
  left: number
  top: number
  width: number
  height: number
}

/** Padding the spotlight leaves around the real target. */
const TOUR_PAD = 8

/** Distance between the spotlight edge and the tip card. */
const TIP_MARGIN = 14

const SANDBOX_OPTIONS: ReadonlyArray<{ mode: SandboxMode; titleKey: keyof typeof en; body: keyof typeof en }> = [
  { mode: 'read-only', titleKey: 'wizSandboxReadOnly', body: 'wizSandboxReadOnlyBody' },
  { mode: 'workspace-write', titleKey: 'wizSandboxWrite', body: 'wizSandboxWriteBody' },
  { mode: 'danger-full-access', titleKey: 'wizSandboxFull', body: 'wizSandboxFullBody' },
]

/** One step's fenced plan: namespace plus ops derived from the fresh value. */
interface WizardPlan {
  ns: string
  plan: (freshValue: unknown) => SettingsPathOpView[]
}

/** The eight-step overlay. */
export function WelcomeWizard(props: WelcomeWizardProps): ReactNode {
  const { complete, useWizard, useModels, store, modelsController, operations, api, schema, t } = props
  const state = useWizard(snapshot => snapshot)
  const models = useModels(snapshot => snapshot)
  const modelGroups = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)
  const [sandbox, setSandbox] = useState<SandboxMode>('workspace-write')
  const [sandboxStored, setSandboxStored] = useState<SandboxMode | undefined>(undefined)
  const [sandboxBaseline, setSandboxBaseline] = useState<SandboxMode>('workspace-write')
  const [providerBaseline, setProviderBaseline] = useState<{ value: unknown } | undefined>(undefined)
  const [choice, setChoice] = useState<IntelligenceChoice>({ compaction: true, keeper: true, whiteboard: true })
  const [helperStored, setHelperStored] = useState<StoredHelperState>(() => helperStateFromOrchestration(undefined))
  const [writeBusy, setWriteBusy] = useState(false)
  const writeBusyRef = useRef(false)
  const storedLoadedRef = useRef(false)
  const [addOpen, setAddOpen] = useState(false)
  const [stop, setStop] = useState(0)
  // The tour is its own overlay layer: while it runs the wizard dialog is not
  // rendered at all, so exactly one layer owns the screen.
  const [tourStarted, setTourStarted] = useState(false)
  // The dialog is the modal's focus anchor: every step change moves focus into
  // the panel so the arrow keys and Escape act on the step the user sees.
  const dialogRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (state.status === 'idle') void store.load()
  }, [store, state.status])

  useEffect(() => {
    if (!state.visible || tourStarted) return
    dialogRef.current?.focus({ preventScroll: true })
  }, [state.visible, state.wizard.step, tourStarted])

  useEffect(() => {
    if (models.status === 'idle') void modelsController.load()
  }, [modelsController, models.status])

  useEffect(() => {
    if (state.visible) void refreshModelGroups()
  }, [state.visible])

  // Start every step from the stored values. The shipped defaults apply only
  // when nothing is stored; reopening the guide reloads the stored choices so
  // a re-run never silently changes a value the owner already chose.
  useEffect(() => {
    if (!state.visible) {
      storedLoadedRef.current = false
      return
    }
    if (storedLoadedRef.current || models.status !== 'ready') return
    storedLoadedRef.current = true
    const permission = models.namespaces.get('permission')?.value
    const preset = permission !== null && typeof permission === 'object' && !Array.isArray(permission)
      ? (permission as Record<string, unknown>)['defaultPreset']
      : undefined
    if (preset === 'read-only' || preset === 'workspace-write' || preset === 'danger-full-access') {
      setSandbox(preset)
      setSandboxStored(preset)
      setSandboxBaseline(preset)
    } else {
      setSandbox('workspace-write')
      setSandboxStored(undefined)
      setSandboxBaseline('workspace-write')
    }
    const defaultModelNamespace = models.namespaces.get('agent-default-model')
    setProviderBaseline(defaultModelNamespace === undefined ? undefined : { value: defaultModelNamespace.value })
    const storedHelpers = helperStateFromOrchestration(models.namespaces.get(ORCHESTRATION_NS)?.value)
    setHelperStored(storedHelpers)
    setChoice({
      compaction: storedHelpers.compaction,
      keeper: storedHelpers.keeper,
      whiteboard: storedHelpers.whiteboard,
    })
  }, [models.namespaces, models.status, state.visible])

  // A completed installation releases the coordinator's slot immediately; a
  // step still deciding renders nothing and blocks nothing.
  useEffect(() => {
    if (state.status === 'ready' && !state.visible) complete()
  }, [complete, state.status, state.visible])

  // Arrow keys navigate the flow wherever focus sits inside the modal; a text
  // field keeps its own arrow behaviour, and a focused radio group keeps its
  // arrows for moving the selection instead of answering or skipping the step.
  // The tour overlay owns its keys while it runs, so this listener stands down
  // then. The agents step asks a question, so the arrow must not answer it by
  // advancing while no run is in flight; the web step validates and writes on
  // its own Continue, so the blind arrow skip must not bypass it. Those steps'
  // own controls own the move.
  useEffect(() => {
    if (!state.visible || tourStarted) return undefined
    const current = state.wizard
    const at = WIZARD_STEPS.indexOf(current.step)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.target instanceof HTMLElement
        && event.target.closest('input, textarea, select, [contenteditable="true"], [role="radio"]') !== null) return
      if (event.key === 'ArrowRight' && current.step !== 'done') {
        if (current.step === 'agents' && store.store.getSnapshot().analysis == null) return
        if (current.step === 'web') return
        event.preventDefault()
        store.dispatch({ type: 'continue' })
        return
      }
      if (event.key === 'ArrowLeft' && at > 0 && current.step !== 'done') {
        event.preventDefault()
        store.dispatch({ type: 'goto', step: WIZARD_STEPS[at - 1] ?? 'welcome' })
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [store, state.visible, state.wizard, tourStarted])

  const defaultRow = useMemo(
    () => models.rows.find(row => row.entry.provider === WIZARD_FREE_PROVIDER),
    [models.rows],
  )
  const taken = useMemo(() => models.rows.map(row => row.entry.provider), [models.rows])
  // Rows the provider step renders under the featured route card: one row per
  // route id, and never a plain row for the provider the rich card above
  // already explains (Kilo, the seeded free default).
  const configuredProviders = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; configured: boolean }>()
    for (const row of models.rows) {
      if (!row.configured && !row.entry.active) continue
      if (row.entry.provider === WIZARD_FREE_PROVIDER) continue
      byId.set(row.entry.provider, { id: row.entry.provider, name: row.entry.displayName, configured: row.configured })
    }
    return [...byId.values()]
  }, [models.rows])
  const protocols = useMemo(() => protocolChoices(models.namespaces.get('llm-pi-ai'), schema), [models.namespaces, schema])
  // The default-route facts come from the same join the Models page renders:
  // the live row and its resolved profile, with the shipped preset as the
  // pre-connection fallback. Nothing about the route is baked into prose.
  const defaultRoute = useMemo(
    () => deriveDefaultRoute({ rows: models.rows, namespaces: models.namespaces, schema }),
    [models.rows, models.namespaces, schema],
  )
  // The stored default model row: its group id (after the group-only contract)
  // or the shipped free group when the document carries none yet.
  const defaultModelNamespace = models.namespaces.get('agent-default-model')
  const storedDefaultModel = useMemo(() => {
    const raw = defaultModelNamespace?.value
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
  }, [defaultModelNamespace])
  const storedDefaultChain = typeof storedDefaultModel?.['chain'] === 'string' && storedDefaultModel['chain'] !== ''
    ? storedDefaultModel['chain']
    : undefined
  const defaultChain = storedDefaultChain
    ?? (modelGroups.some(group => group.id === WIZARD_FREE_CHAIN) ? WIZARD_FREE_CHAIN : undefined)
  const defaultGroupLabel = defaultChain === undefined
    ? undefined
    : modelGroups.find(group => group.id === defaultChain)?.label ?? defaultChain
  // Operator overrides for the web-search plan rows ride the same settings
  // record the provider-catalog overrides do.
  const webPlans = useMemo(
    () => parseWebSearchPlanOverrides(models.namespaces.get(ORCHESTRATION_NS)?.value),
    [models.namespaces],
  )
  const helperRoute = useMemo(
    () => defaultGroupLabel === undefined
      ? `${defaultRoute.name} · ${defaultRoute.model}`
      : `${defaultRoute.name} · ${defaultGroupLabel}`,
    [defaultGroupLabel, defaultRoute],
  )
  // The web step's shared-key offer reuses the live DeepSeek credential state:
  // the row's resolved reference, or the conventional derived one, as the
  // Models join already described it.
  const deepSeekConfigured = useMemo(() => {
    const row = models.rows.find(candidate => candidate.entry.provider === 'deepseek-official')
    return row !== undefined && providerKeyConfigured(row)
  }, [models.rows])

  if (!state.visible) return null

  const wizard = state.wizard
  const step = wizard.step
  const stepIndex = WIZARD_STEPS.indexOf(step)

  const finish = (): void => {
    void store.finish().then((persisted) => { if (persisted) store.close() })
  }
  const continueStep = (): void => { store.dispatch({ type: 'continue' }) }
  // Skipping the whole tour closes the guide for good: it writes the same
  // completion marker as Finish, so it never returns on the next load.
  const skipWholeTour = (): void => {
    store.skipWholeTour()
    void store.finish().then((persisted) => { if (persisted) store.close() })
  }
  /** Apply one step's fenced plans against the latest documents before
   * advancing. A refusal stays on the step that caused it with the Host's
   * diagnostic, and marks nothing configured. A synchronous ref guard makes
   * two quick clicks one step transition. */
  const persistAndContinue = (
    plans: readonly WizardPlan[],
    origin: WizardStepId,
    onApplied?: () => void,
  ): void => {
    if (writeBusyRef.current) return
    if (plans.length === 0) {
      // Nothing changed or missing: advance without writing at all.
      onApplied?.()
      continueStep()
      return
    }
    writeBusyRef.current = true
    setWriteBusy(true)
    void (async () => {
      for (const { ns, plan } of plans) {
        const outcome = await applyFenced(api, ns, view => ({ ops: plan(view?.value) }))
        if (outcome.error !== null) return fencedFailureText(t, outcome.error)
        if (outcome.view !== undefined) await modelsController.applyWritten(outcome.view)
      }
      return null
    })().then((failure) => {
      writeBusyRef.current = false
      setWriteBusy(false)
      if (failure !== null) {
        store.noteWriteFailure(origin, failure)
        return
      }
      onApplied?.()
      store.dispatch({ type: 'configured' })
      continueStep()
    })
  }
  // Accepting the shipped default saves the group-only shape only when the
  // stored default row was missing or wholly blank at load and is still blank
  // in the latest document; a stored route (including a deliberate single
  // model) is kept exactly as stored.
  const providerContinue = (): void => {
    if (providerBaseline === undefined || defaultChain === undefined) {
      continueStep()
      return
    }
    const baselineBlank = providerDefaultWrites(providerBaseline.value, defaultChain).length > 0
    if (!baselineBlank) {
      continueStep()
      return
    }
    const chain = defaultChain
    persistAndContinue([
      { ns: 'agent-default-model', plan: fresh => providerDefaultOps(fresh, { chain, baselineBlank }) },
    ], 'provider')
  }
  const securityContinue = (): void => {
    if (sandboxStored !== undefined && sandbox === sandboxStored && sandboxBaseline === sandbox) {
      continueStep()
      return
    }
    const selected = sandbox
    const choice = { mode: selected, baseline: sandboxBaseline, storedPresent: sandboxStored !== undefined }
    persistAndContinue([
      { ns: 'permission', plan: fresh => sandboxWriteOps(fresh, choice) },
    ], 'security', () => { setSandboxStored(selected); setSandboxBaseline(selected) })
  }
  const intelligenceContinue = (): void => {
    const effective: IntelligenceChoice = { ...choice }
    if (effective.compaction === helperStored.compaction
      && effective.keeper === helperStored.keeper
      && effective.whiteboard === helperStored.whiteboard) {
      continueStep()
      return
    }
    persistAndContinue([
      { ns: 'enpoi-orchestration', plan: fresh => intelligenceWriteOps(effective, helperStored, fresh) },
    ], 'intelligence', () => {
      setHelperStored({
        ...helperStored,
        compaction: effective.compaction,
        keeper: effective.keeper,
        whiteboard: effective.whiteboard,
        compactionSeatPresent: helperStored.compactionSeatPresent,
        keeperSeatPresent: helperStored.keeperSeatPresent || effective.keeper,
        toolsKeeper: effective.keeper,
        contextKeeperEnabled: effective.keeper,
        boardEnabled: effective.whiteboard,
      })
    })
  }
  const agentsAnalyse = (): void => {
    store.dispatch({ type: 'configured' })
    void store.startAnalysis()
    continueStep()
  }
  // The forward control once a run is already in flight: the step advances
  // exactly like the Investigate path does, without starting another run.
  const agentsContinue = (): void => {
    store.dispatch({ type: 'configured' })
    continueStep()
  }

  // The tour layer replaces the wizard dialog for as long as it runs.
  if (step === 'tour' && tourStarted) {
    return (
      <TourOverlay
        t={t}
        stop={stop}
        stepNumber={WIZARD_STEPS.indexOf('tour') + 1}
        stepCount={WIZARD_STEPS.length}
        onStop={setStop}
        onBack={() => { setTourStarted(false) }}
        onFinish={() => {
          setTourStarted(false)
          store.dispatch({ type: 'configured' })
          store.dispatch({ type: 'continue' })
        }}
        onSkip={() => {
          setTourStarted(false)
          store.dispatch({ type: 'skip-tour' })
        }}
      />
    )
  }

  return (
    <div className={styles.backdrop} role="presentation">
      <section
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label={t('wizTitle')}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            if (step === 'done') finish()
            else if (step === 'tour') store.dispatch({ type: 'skip-tour' })
            else store.dispatch({ type: 'skip' })
          }
        }}
      >
        <nav className={styles.rail} aria-label={t('wizSteps')}>
          {WIZARD_STEPS.map((id, index) => {
            const stepState = wizard.states[id]
            return (
              <button
                key={id}
                type="button"
                className={styles.railItem}
                data-state={stepState}
                data-active={id === step}
                aria-label={t(stepNameKey(id))}
                onClick={() => { store.dispatch({ type: 'goto', step: id }) }}
              >
                <span className={styles.railIndex}>{index + 1}</span>
                <span className={styles.railLabel}>{t(stepNameKey(id))}</span>
              </button>
            )
          })}
        </nav>

        <div className={styles.panel}>
          <p className={styles.eyebrow}>{t('wizEyebrow').replace('{n}', String(stepIndex + 1)).replace('{name}', t(stepNameKey(step)))}</p>
          {step === 'welcome' && (
            <WelcomeStep t={t} onContinue={continueStep} onSkipAll={skipWholeTour} />
          )}
          {step === 'security' && (
            <SecurityStep t={t} mode={sandbox} busy={writeBusy} onMode={setSandbox} onContinue={securityContinue} onSkip={() => { store.dispatch({ type: 'skip' }) }} onBack={() => { store.dispatch({ type: 'goto', step: 'welcome' }) }} />
          )}
          {step === 'provider' && (
            <ProviderStep
              t={t}
              route={defaultRoute}
              defaultGroup={defaultGroupLabel}
              providers={configuredProviders}
              installed={defaultRow !== undefined}
              configured={defaultRow?.configured === true}
              onAdd={() => { setAddOpen(true) }}
              onContinue={providerContinue}
              onBack={() => { store.dispatch({ type: 'goto', step: 'security' }) }}
            />
          )}
          {step === 'web' && (
            <WelcomeWebStep
              t={t}
              operations={operations}
              planOverrides={webPlans}
              deepSeekConfigured={deepSeekConfigured}
              onApplied={(pendingRestart) => {
                // The host accepted the writes; a reconcile that needs a
                // restart is named on every later step until the wizard closes,
                // with the host's own diagnostic alongside the notice.
                if (pendingRestart !== null) store.notePendingRestart(pendingRestart.message)
                store.dispatch({ type: 'configured' })
                store.dispatch({ type: 'continue' })
              }}
              onSkip={() => { store.dispatch({ type: 'skip' }) }}
              onBack={() => { store.dispatch({ type: 'goto', step: 'provider' }) }}
            />
          )}
          {step === 'intelligence' && (
            <IntelligenceStep
              t={t}
              helperRoute={helperRoute}
              choice={choice}
              onChoice={setChoice}
              onContinue={intelligenceContinue}
              onSkip={() => { store.dispatch({ type: 'skip' }) }}
              onBack={() => { store.dispatch({ type: 'goto', step: 'web' }) }}
            />
          )}
          {step === 'tour' && (
            <TourStep
              t={t}
              onStart={() => { setStop(0); setTourStarted(true) }}
              onSkip={() => { store.dispatch({ type: 'skip-tour' }) }}
            />
          )}
          {step === 'agents' && (
            <AgentsStep
              t={t}
              analysis={state.analysis}
              onAnalyse={agentsAnalyse}
              onSkip={() => { store.dispatch({ type: 'skip' }) }}
              onContinue={agentsContinue}
              onBack={() => { store.dispatch({ type: 'goto', step: 'tour' }) }}
            />
          )}
          {step === 'done' && (
            <DoneStep
              t={t}
              route={defaultRoute}
              skipped={skippedSteps(wizard)}
              analysis={state.analysis}
              error={state.error}
              saving={state.status === 'saving'}
              onFinish={finish}
              onReplay={() => { store.dispatch({ type: 'restart' }) }}
            />
          )}

          {state.writeFailure !== null && state.writeFailure.step === step && (
            <p className={styles.error} role="alert" data-wiz-write-error>{state.writeFailure.message}</p>
          )}
          {state.pendingRestart !== null && (
            <p className={styles.pendingNotice} role="status" data-wiz-pending-restart>
              {t('wizWebPendingRestart')} {state.pendingRestart}
            </p>
          )}
        </div>

        <AddProviderModal
          open={addOpen}
          taken={taken}
          protocols={protocols}
          overrides={models.providerOverrides}
          api={api}
          t={t}
          readOnly={false}
          onClose={async (created) => {
            // The modal stays up until the provider panel behind it carries
            // the new route, so the result is visible when the form closes.
            try {
              if (created) await modelsController.load()
            } finally {
              setAddOpen(false)
            }
            if (created === true) store.dispatch({ type: 'configured' })
          }}
        />
      </section>
    </div>
  )
}

/** Locale key for one step name. */
function stepNameKey(id: WizardStepId): keyof typeof en {
  switch (id) {
    case 'welcome': return 'wizNameWelcome'
    case 'security': return 'wizNameSecurity'
    case 'provider': return 'wizNameProvider'
    case 'web': return 'wizNameWeb'
    case 'intelligence': return 'wizNameIntelligence'
    case 'tour': return 'wizNameTour'
    case 'agents': return 'wizNameAgents'
    case 'done': return 'wizNameDone'
    /* v8 ignore next -- closed union; every step id is handled above */
    default: return 'wizNameWelcome'
  }
}

type T = (key: keyof typeof en, params?: Record<string, unknown>) => string

/**
 * One small key glyph beside a wizard action, matching the demo's key hints.
 * It stays out of the accessible name: the button reads as its label alone.
 */
function KeyHint({ glyph, side }: { glyph: string; side: 'before' | 'after' }): ReactNode {
  return <kbd className={styles.keyHint} data-side={side} data-wiz-key={side} aria-hidden="true">{glyph}</kbd>
}

function WelcomeStep({ t, onContinue, onSkipAll }: { t: T; onContinue: () => void; onSkipAll: () => void }): ReactNode {
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizTitle')}</h2>
      <p className={styles.lead}>{t('wizWelcomeLead')}</p>
      <div className={styles.cards}>
        <div className={styles.card}><h3>{t('wizCardOneTitle')}</h3><p>{t('wizCardOneBody')}</p></div>
        <div className={styles.card}><h3>{t('wizCardTwoTitle')}</h3><p>{t('wizCardTwoBody')}</p></div>
        <div className={styles.card}><h3>{t('wizCardThreeTitle')}</h3><p>{t('wizCardThreeBody')}</p></div>
      </div>
      <p className={styles.fineprint}>{t('wizWelcomeFineprint')}</p>
      <div className={styles.actions}>
        <Button variant="primary" onClick={onContinue}>{t('wizStart')}<KeyHint glyph="→" side="after" /></Button>
        <Button onClick={onSkipAll}>{t('wizSkipTour')}</Button>
      </div>
    </div>
  )
}

function SecurityStep({ t, mode, busy, onMode, onContinue, onSkip, onBack }: {
  t: T
  mode: SandboxMode
  busy: boolean
  onMode: (mode: SandboxMode) => void
  onContinue: () => void
  onSkip: () => void
  onBack: () => void
}): ReactNode {
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizSecurityHeading')}</h2>
      <div className={styles.cards}>
        <div className={styles.card}><h3>{t('wizLoopbackTitle')}</h3><p>{t('wizLoopbackBody')}</p></div>
        <div className={styles.card}><h3>{t('wizTrustedTitle')}</h3><p>{t('wizTrustedBody')}</p></div>
      </div>
      <h3 className={styles.subhead}>{t('wizSandboxSubhead')}</h3>
      <div className={styles.radios} role="radiogroup" aria-label={t('wizSandboxSubhead')}>
        {SANDBOX_OPTIONS.map(option => (
          <button
            key={option.mode}
            type="button"
            role="radio"
            aria-checked={mode === option.mode}
            className={styles.radio}
            data-active={mode === option.mode}
            onClick={() => { onMode(option.mode) }}
          >
            <strong>{t(option.titleKey)}</strong>
            <span>{t(option.body)}</span>
          </button>
        ))}
      </div>
      <p className={styles.fineprint}>{t('wizSandboxFineprint')}</p>
      <div className={styles.actions}>
        <Button onClick={onBack}><KeyHint glyph="←" side="before" />{t('wizBack')}</Button>
        <Button variant="primary" onClick={onContinue} disabled={busy}>{t('wizContinue')}<KeyHint glyph="→" side="after" /></Button>
        <Button onClick={onSkip}>{t('wizWebSkip')}</Button>
      </div>
    </div>
  )
}

function ProviderStep({ t, route, defaultGroup, providers, installed, configured, onAdd, onContinue, onBack }: {
  t: T
  /** Live facts of the shipped default route, preset-backed before the join settles. */
  route: DefaultRouteFacts
  /** Label of the preselected default model group (the shipped Free group). */
  defaultGroup: string | undefined
  /** Live routes the panel lists; the step's own add refreshes this list. */
  providers: readonly { id: string; name: string; configured: boolean }[]
  installed: boolean
  configured: boolean
  onAdd: () => void
  onContinue: () => void
  onBack: () => void
}): ReactNode {
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizProviderHeading')}</h2>
      <p className={styles.lead}>{t('wizProviderLead')}</p>
      <div className={styles.route} data-state={configured ? 'configured' : installed ? 'installed' : 'missing'}>
        <strong>{configured
          ? t('wizProviderConfigured', { provider: route.name })
          : installed
            ? t('wizProviderInstalled', { provider: route.name })
            : t('wizProviderMissing', { provider: route.name })}</strong>
        <span>
          {t('wizProviderRoute', { id: route.id, protocol: route.protocol, baseURL: route.baseURL })}
          {route.free ? ` · ${t('wizProviderFreeTier')}` : ` · ${t('wizProviderKeyRequired')}`}
        </span>
        <span>{route.free ? t('wizProviderFree') : t('wizProviderDefaultHint')}</span>
        {defaultGroup !== undefined && (
          <strong data-wiz-default-group>{t('wizProviderDefaultGroup', { group: defaultGroup })}</strong>
        )}
      </div>
      <div className={styles.providerPanel} data-wiz-providers>
        {providers.map(provider => (
          <div
            key={provider.id}
            className={styles.providerRow}
            data-state={provider.configured ? 'configured' : 'installed'}
          >
            <strong title={provider.name}>{provider.name}</strong>
            <span title={provider.id}>{provider.id}</span>
          </div>
        ))}
      </div>
      <p className={styles.fineprint}>{t('wizProviderFineprint')}</p>
      <div className={styles.actions}>
        <Button onClick={onBack}><KeyHint glyph="←" side="before" />{t('wizBack')}</Button>
        <Button variant="primary" onClick={onAdd}>{t('wizProviderAdd')}</Button>
        <Button onClick={onContinue}>{t('wizContinue')}<KeyHint glyph="→" side="after" /></Button>
      </div>
    </div>
  )
}

function IntelligenceStep({ t, helperRoute, choice, onChoice, onContinue, onSkip, onBack }: {
  t: T
  /** The seat route the helper writes point at, as data. */
  helperRoute: string
  choice: IntelligenceChoice
  onChoice: (choice: IntelligenceChoice) => void
  onContinue: () => void
  onSkip: () => void
  onBack: () => void
}): ReactNode {
  const allOff = !choice.compaction && !choice.keeper && !choice.whiteboard
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizIntelligenceHeading')}</h2>
      <p className={styles.lead}>{t('wizIntelligenceLead')}</p>
      <div className={styles.toggles}>
        <Toggle
          title={t('wizCompactionTitle')}
          sub={t('wizCompactionSub')}
          on={choice.compaction}
          onToggle={() => { onChoice({ ...choice, compaction: !choice.compaction }) }}
          chip={choice.compaction ? t('wizCompactionChipLlm', { route: helperRoute }) : t('wizCompactionChipMechanical')}
          tone={choice.compaction ? 'llm' : 'off'}
        />
        <Toggle
          title={t('wizKeeperTitle')}
          sub={t('wizKeeperSub')}
          on={choice.keeper}
          onToggle={() => { onChoice({ ...choice, keeper: !choice.keeper }) }}
          chip={t('wizKeeperChip', { route: helperRoute })}
          tone="llm"
        />
        <Toggle
          title={t('wizWhiteboardTitle')}
          sub={t('wizWhiteboardSub')}
          on={choice.whiteboard}
          onToggle={() => { onChoice({ ...choice, whiteboard: !choice.whiteboard }) }}
          chip={t('wizWhiteboardChip')}
          tone="off"
        />
      </div>
      <p className={styles.fineprint}>{t('wizIntelligenceFineprint')}</p>
      <div className={styles.actions}>
        <Button onClick={onBack}><KeyHint glyph="←" side="before" />{t('wizBack')}</Button>
        <Button variant="primary" onClick={onContinue}>{allOff ? t('wizContinueOff') : t('wizContinue')}<KeyHint glyph="→" side="after" /></Button>
        <Button onClick={onSkip}>{t('wizWebSkip')}</Button>
      </div>
    </div>
  )
}

function Toggle({ title, sub, on, onToggle, chip, tone }: {
  title: string
  sub: string
  on: boolean
  onToggle: () => void
  chip: string
  /** Chip emphasis: 'llm' is the amber model-call note, 'off' the green no-call note. */
  tone: 'llm' | 'off'
}): ReactNode {
  return (
    <div className={styles.toggle} data-on={on}>
      <div className={styles.toggleHead}>
        <strong>{title}</strong>
        <button type="button" role="switch" aria-checked={on} aria-label={title} className={styles.switch} onClick={onToggle}>
          <span className={styles.knob} />
        </button>
      </div>
      <p>{sub}</p>
      <span className={styles.chip} data-tone={tone}>{chip}</span>
    </div>
  )
}

/** The tour intro panel inside the wizard; starting hands over to {@link TourOverlay}. */
function TourStep({ t, onStart, onSkip }: {
  t: T
  onStart: () => void
  onSkip: () => void
}): ReactNode {
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizTourHeading')}</h2>
      <p className={styles.lead}>{t('wizTourLead')}</p>
      <p className={styles.fineprint}>{t('wizTourFineprint')}</p>
      <div className={styles.actions}>
        <Button variant="primary" onClick={onStart}>{t('wizTourStart')}</Button>
        <Button onClick={onSkip}>{t('wizSkipTour')}</Button>
      </div>
    </div>
  )
}

/** Measure one element's viewport rectangle. */
function rectOf(element: Element): TourRect {
  const box = element.getBoundingClientRect()
  return { left: box.left, top: box.top, width: box.width, height: box.height }
}

/** Whether two measurements name the same box (sub-pixel jitter is not a move). */
function sameRect(left: TourRect | null, right: TourRect | null): boolean {
  if (left === null || right === null) return left === right
  return Math.abs(left.left - right.left) < 0.5
    && Math.abs(left.top - right.top) < 0.5
    && Math.abs(left.width - right.width) < 0.5
    && Math.abs(left.height - right.height) < 0.5
}

/**
 * Place the tip beside the spotlight for one stop, clamped to the viewport. A
 * target this build does not mount (the Context Dashboard trigger on a fresh
 * install, for example) has no spotlight to sit beside: the tip centers on the
 * viewport alone, so the stop stays readable instead of pointing at nothing.
 */
function tipAt(rect: TourRect | null, place: typeof TOUR_STOPS[number]['place'], size: { width: number; height: number }): { left: number; top: number } {
  const width = window.innerWidth || 1024
  const height = window.innerHeight || 768
  if (rect === null) {
    return {
      left: Math.max(16, (width - size.width) / 2),
      top: Math.max(64, (height - size.height) / 2),
    }
  }
  const hole = {
    left: rect.left - TOUR_PAD,
    top: rect.top - TOUR_PAD,
    width: rect.width + TOUR_PAD * 2,
    height: rect.height + TOUR_PAD * 2,
  }
  let left: number
  let top: number
  switch (place) {
    case 'right':
      left = hole.left + hole.width + TIP_MARGIN
      top = hole.top + hole.height / 2 - size.height / 2
      break
    case 'left':
      left = hole.left - size.width - TIP_MARGIN
      top = hole.top + hole.height / 2 - size.height / 2
      break
    case 'top':
      left = hole.left + hole.width / 2 - size.width / 2
      top = hole.top - size.height - TIP_MARGIN
      break
    default:
      left = hole.left + hole.width / 2 - size.width / 2
      top = hole.top + hole.height + TIP_MARGIN
      break
  }
  return {
    left: Math.max(16, Math.min(left, width - size.width - 16)),
    top: Math.max(64, Math.min(top, height - size.height - 16)),
  }
}

/**
 * The tour layer: a full-viewport scrim that owns every pointer event, a
 * spotlight hole that follows the real target, and the tip card. The wizard
 * dialog is not rendered while this layer is, so exactly one layer is on
 * screen; Back leaves the layer at the first stop instead of dead-ending.
 */
function TourOverlay({ t, stop, stepNumber, stepCount, onStop, onBack, onFinish, onSkip }: {
  t: T
  stop: number
  stepNumber: number
  stepCount: number
  onStop: (stop: number) => void
  onBack: () => void
  onFinish: () => void
  onSkip: () => void
}): ReactNode {
  const current = TOUR_STOPS[stop] ?? TOUR_STOPS[0]
  const [rect, setRect] = useState<TourRect | null>(null)
  const [tip, setTip] = useState<{ left: number; top: number } | null>(null)
  const layerRef = useRef<HTMLDivElement | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)

  const measure = useCallback(() => {
    const target = document.querySelector(current.target)
    const next = target === null ? null : rectOf(target)
    setRect(previous => sameRect(previous, next) ? previous : next)
  }, [current.target])

  useLayoutEffect(() => { measure() }, [measure])

  // The real interface can move under the layer (a resize, a scrolling rail, a
  // late layout settle): one animation-frame loop re-measures the target and
  // publishes only real moves, so the spotlight follows the surface instead of
  // freezing at the first frame.
  useEffect(() => {
    let frame = requestAnimationFrame(function tick() {
      measure()
      frame = requestAnimationFrame(tick)
    })
    return () => { cancelAnimationFrame(frame) }
  }, [measure])

  // The tip is measured after its content changes, then placed beside the hole.
  useLayoutEffect(() => {
    const element = tipRef.current
    if (element === null) return
    const box = element.getBoundingClientRect()
    setTip(tipAt(rect, current.place, { width: box.width, height: box.height }))
  }, [rect, stop, current.place])

  useEffect(() => { layerRef.current?.focus({ preventScroll: true }) }, [stop])

  const back = (): void => { if (stop > 0) onStop(stop - 1); else onBack() }
  const forward = (): void => { if (stop < TOUR_STOPS.length - 1) onStop(stop + 1); else onFinish() }

  return (
    <div
      ref={layerRef}
      className={styles.tourLayer}
      data-dsh-tour-overlay
      role="dialog"
      aria-modal="true"
      aria-label={t('wizNameTour')}
      tabIndex={-1}
      onKeyDown={(event) => {
        // The layer owns these keys outright: stop the event so the wizard's
        // document listener can never double-handle a finish or scroll the page.
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onSkip() }
        else if (event.key === 'ArrowRight') { event.preventDefault(); event.stopPropagation(); forward() }
        else if (event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); back() }
      }}
    >
      {rect !== null && (
        <div
          className={styles.tourHole}
          data-dsh-tour-hole
          style={{
            left: rect.left - TOUR_PAD,
            top: rect.top - TOUR_PAD,
            width: rect.width + TOUR_PAD * 2,
            height: rect.height + TOUR_PAD * 2,
          }}
        >
          <span className={styles.tourRing} />
        </div>
      )}
      <div
        ref={tipRef}
        className={styles.tourTip}
        data-dsh-tour-tip
        style={{
          visibility: tip === null ? 'hidden' : 'visible',
          left: tip?.left ?? 0,
          top: tip?.top ?? 0,
        }}
      >
        <p className={styles.eyebrow}>
          {t('wizEyebrow').replace('{n}', `${stepNumber} of ${stepCount}`).replace('{name}', t('wizNameTour'))}
        </p>
        <p className={styles.tourCount} data-dsh-tour-count>
          {t('wizTourStop').replace('{n}', String(stop + 1)).replace('{total}', String(TOUR_STOPS.length))}
        </p>
        <h2 className={styles.heading}>{t(current.titleKey)}</h2>
        <p className={styles.tourBody}>{t(current.body)}</p>
        <div className={styles.tourDots} aria-hidden="true">
          {TOUR_STOPS.map((entry, index) => (
            <i key={entry.target} data-on={index === stop || undefined} />
          ))}
        </div>
        <div className={styles.actions}>
          <Button onClick={back}><KeyHint glyph="←" side="before" />{t('wizBack')}</Button>
          {stop < TOUR_STOPS.length - 1
            ? <Button variant="primary" onClick={forward}>{t('wizNext')}<KeyHint glyph="→" side="after" /></Button>
            : <Button variant="primary" onClick={forward}>{t('wizTourFinish')}<KeyHint glyph="→" side="after" /></Button>}
          <Button onClick={onSkip}>{t('wizSkipTour')}</Button>
        </div>
      </div>
    </div>
  )
}

function AgentsStep({ t, analysis, onAnalyse, onSkip, onContinue, onBack }: {
  t: T
  analysis: WelcomeWizardState['analysis']
  onAnalyse: () => void
  onSkip: () => void
  /** Forward control while a run is already in flight. */
  onContinue: () => void
  onBack: () => void
}): ReactNode {
  // One line of step copy states the run's outcome; progress and the review
  // surface itself live in the frame-wide chip, never in this card. A run in
  // flight swaps the offer buttons for the status line plus Continue, so the
  // step always keeps a forward control and a Back to the tour step.
  const status = analysis === null || analysis === undefined
    ? null
    : analysis.state === 'running'
      ? t('wizAnalyseRunning')
      : analysis.state === 'succeeded'
        ? t('wizAnalysisReady')
        : `${t('wizAnalysisFailed')}: ${analysis.error ?? ''}`
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizAgentsHeading')}</h2>
      <p className={styles.lead}>{t('wizAgentsLead')}</p>
      <div className={styles.cards}>
        <div className={styles.card} data-agent="orchestrator"><h3>{t('wizAgentOrchestrator')}</h3><p>{t('wizAgentOrchestratorBody')}</p></div>
        <div className={styles.card} data-agent="sysadmin"><h3>{t('wizAgentSysadmin')}</h3><p>{t('wizAgentSysadminBody')}</p></div>
        <div className={styles.card} data-agent="creator"><h3>{t('wizAgentCreator')}</h3><p>{t('wizAgentCreatorBody')}</p></div>
      </div>
      <div className={styles.offer}>
        <h3>{t('wizAnalyseTitle')}</h3>
        <p>{t('wizAnalyseBody')}</p>
        {status !== null
          ? <p className={styles.fineprint} data-wiz-analysis-status>{status}</p>
          : (
            <div className={styles.actions}>
              <Button variant="primary" onClick={onAnalyse}>{t('wizAnalyseStart')}</Button>
              <Button onClick={onSkip}>{t('wizAnalyseSkip')}</Button>
            </div>
          )}
      </div>
      <div className={styles.actions}>
        <Button onClick={onBack}><KeyHint glyph="←" side="before" />{t('wizBack')}</Button>
        {status !== null && (
          <Button variant="primary" onClick={onContinue}>{t('wizContinue')}<KeyHint glyph="→" side="after" /></Button>
        )}
      </div>
    </div>
  )
}

function DoneStep({ t, route, skipped, analysis, error, saving, onFinish, onReplay }: {
  t: T
  /** Live facts of the shipped default route the skipped provider step keeps. */
  route: DefaultRouteFacts
  skipped: readonly WizardStepId[]
  analysis: WelcomeWizardState['analysis']
  error: string | null
  saving: boolean
  onFinish: () => void
  onReplay: () => void
}): ReactNode {
  const skippedLine = (id: WizardStepId): keyof typeof en => {
    switch (id) {
      case 'security': return 'wizSkippedSecurity'
      case 'provider': return route.free ? 'wizSkippedProviderFree' : 'wizSkippedProviderPaid'
      case 'web': return 'wizSkippedWeb'
      case 'intelligence': return 'wizSkippedIntelligence'
      case 'tour': return 'wizSkippedTour'
      case 'agents': return 'wizSkippedAgents'
      /* v8 ignore next 2 -- welcome and done never reach the Done page's skip list */
      default: return 'wizSkippedSecurity'
    }
  }
  return (
    <div className={styles.step}>
      <h2 className={styles.heading}>{t('wizDoneHeading')}</h2>
      <p className={styles.lead}>{skipped.length === 0 ? t('wizDoneLeadNoSkips') : t('wizDoneLeadSkips')}</p>
      {skipped.length > 0 && (
        <div className={styles.card}>
          <h3>{t('wizDoneSkippedCard', { n: skipped.length })}</h3>
          <ul>{skipped.map(id => <li key={id}>{t(skippedLine(id), { provider: route.name })}</li>)}</ul>
        </div>
      )}
      <div className={styles.card}>
        <h3>{t('wizDoneCreatorTitle')}</h3>
        <p>{t('wizDoneCreatorBody')}</p>
      </div>
      {analysis?.state === 'running' ? <p className={styles.fineprint}>{t('wizAnalyseRunning')}</p> : null}
      {error === null ? null : <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.actions}>
        <Button variant="primary" disabled={saving} onClick={onFinish}>{t('wizFinish')}</Button>
        <Button onClick={onReplay}>{t('wizReplay')}</Button>
      </div>
    </div>
  )
}
