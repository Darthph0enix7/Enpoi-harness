/**
 * Settings → Context. One primary switch for the v2 engine, the editable soft
 * limit, the full model pickers for the Keeper and the summariser, and the
 * embedding, memory and board controls. The moved orchestration groups (the
 * background Keeper's runtime knobs and the legacy summariser/pruner policy)
 * sit in a collapsed Advanced card so the section stays short.
 *
 * Every control writes one fenced settings leaf (context-store.ts), so a change
 * is visible to the host on the next model step without a restart. Legacy-only
 * controls stay visible but say so; v2-only ones do the same when the legacy
 * engine is selected.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ModelSelect, ensureModelGroups, getModelGroupsSnapshot, subscribeModelGroups, type ModelDirectoryState, type ModelSelectOverride } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { HostObservable, InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { compactionModels, type CompactionPolicyReadout, type CompactionModelInfo } from './compaction-policy.ts'
import { BudgetCurve, type CurveMarker } from './BudgetCurve.tsx'
import type { ContextSettingsKey } from './context-locales.ts'
import {
  fetchBackfillStatus,
  fetchEmbedderStatus,
  flushContextWrites,
  getContextSettings,
  getContextWriteState,
  refreshContextSettings,
  resetBudgetCurve,
  resetContextGroup,
  setBoardSubagentsWrite,
  setBriefingEnabled,
  setBriefingRole,
  setBriefingTokens,
  setBudgetCurve,
  setContextEngine,
  setContextParam,
  setEmbeddingsTier,
  setHintsEnabled,
  setKeeperChain,
  setRecallParam,
  setSummarizerRoute,
  subscribeContextSettings,
  subscribeContextWriteState,
  BRIEFING_ROLE_IDS,
  type ContextEmbeddingTier,
  type ContextModelRoute,
  type ContextParamGroup,
  type ContextWriteState,
  type BackfillStatusView,
  type EmbedderStatusView,
} from './context-store.ts'
import css from './ContextSettings.module.css'

/** Injected model-group picker translator (the shared picker's own chrome). */
export interface ContextSettingsInjected {
  /** Shared picker chrome copy. */
  modelT: TranslateNS<'model'>
  /** The global catalog-backed directory (the composer/sidebar picker data). */
  directory: {
    available: boolean
    directory: SnapshotStore<ModelDirectoryState>
    load: () => void
  } | null
  /** Effective legacy compaction policy, for the summariser readout. */
  hooks: {
    compactionPolicy: HostObservable<CompactionPolicyReadout>
    /** Global model catalog, used to place the in-use window markers. */
    catalog: HostObservable<ModelCatalog | undefined>
  }
  /** Ensure the model catalog backing the readout is loaded. */
  loadPolicyModels: () => void
}

export type ContextSettingsProps = PropsLocale<'settings.context'> & InjectFace<ContextSettingsInjected>

/** A directory with no provider rows: the shared picker shows its Groups list only. */
const GROUP_ONLY_STATE: ModelDirectoryState = {
  current: null,
  routable: null,
  groups: [],
  failures: [],
  status: 'ready',
  pending: null,
  error: null,
}
const GROUP_ONLY = {
  getSnapshot: () => GROUP_ONLY_STATE,
  subscribe: () => () => {},
} as unknown as SnapshotStore<ModelDirectoryState>

/** Human-readable label key for each briefing role toggle. */
const BRIEFING_ROLE_LABEL_KEYS: Record<string, ContextSettingsKey> = {
  explorer: 'briefingRoleExplorer',
  fixer: 'briefingRoleFixer',
  librarian: 'briefingRoleLibrarian',
  designer: 'briefingRoleDesigner',
  oracle: 'briefingRoleOracle',
}

/** Split a `provider/model` route on the first slash (model ids may contain more). */
function parsePair(value: string): { provider: string; model: string } | undefined {
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

/** Lifecycle copy + dot class for the status line. */
function statusCopy(status: EmbedderStatusView['status'], t: PropsLocale<'settings.context'>['t']): { label: string | undefined; dot: string | undefined } {
  switch (status?.state) {
    case 'ready': return { label: t('statusReady'), dot: css.dotReady }
    case 'loading': return { label: t('statusLoading'), dot: css.dotLoading }
    case 'indexing': return { label: t('statusIndexing'), dot: css.dotIndexing }
    case 'circuit-open': return { label: t('statusCircuit'), dot: css.dotCircuit }
    default: return { label: t('statusOff'), dot: css.dotOff }
  }
}

/** One numeric editor: local draft, commit on blur/Enter (no per-keystroke writes). */
function NumberField({
  label,
  hint,
  value,
  min,
  max,
  step,
  unit,
  onCommit,
}: {
  label: string
  hint?: string
  /** The stored value already scaled into display units. */
  value: number
  min: number
  max: number
  step?: number | undefined
  unit?: string | undefined
  onCommit: (display: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)))
  const commit = (): void => {
    if (draft === null) return
    const raw = Number(draft)
    setDraft(null)
    if (!Number.isFinite(raw)) return
    onCommit(Math.min(max, Math.max(min, raw)))
  }
  return (
    <div className={css.row}>
      <div className={css.rowLabel}>
        <span className={css.rowName}>{label}</span>
        {hint !== undefined && <span className={css.rowHint}>{hint}</span>}
      </div>
      <div className={css.numWrap}>
        <input
          type="number"
          className={css.numInput}
          aria-label={label}
          value={draft ?? shown}
          min={min}
          max={max}
          step={step ?? 1}
          onChange={(event) => { setDraft(event.target.value) }}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
        />
        {unit !== undefined && <span className={css.numFmt}>{unit}</span>}
      </div>
    </div>
  )
}

/** One advanced parameter: stored value × `factor` is what the input shows. */
interface FieldSpec {
  key: string
  labelKey: ContextSettingsKey
  min: number
  max: number
  step?: number
  factor?: number
  unit?: string
}

function AdvancedGroup({
  group,
  title,
  note,
  fields,
  values,
  t,
}: {
  group: ContextParamGroup
  title: string
  note: string
  fields: readonly FieldSpec[]
  values: Readonly<Record<string, number>>
  t: PropsLocale<'settings.context'>['t']
}) {
  return (
    <section className={css.group}>
      <div className={css.groupHead}>
        <span className={css.groupTitle}>{title}</span>
        <button
          type="button"
          className={css.resetBtn}
          onClick={() => { resetContextGroup(group) }}
          title={t('resetGroup')}
          aria-label={t('resetGroup')}
        >
          ↺
        </button>
      </div>
      <div className={css.groupNote}>{note}</div>
      <div className={css.rows}>
        {fields.map((field) => {
          const factor = field.factor ?? 1
          return (
            <NumberField
              key={field.key}
              label={t(field.labelKey)}
              value={(values[field.key] ?? 0) * factor}
              min={field.min}
              max={field.max}
              step={field.step}
              unit={field.unit}
              onCommit={(display) => { setContextParam(group, field.key, display / factor) }}
            />
          )
        })}
      </div>
    </section>
  )
}

/** Background Keeper runtime knobs (moved from Orchestration). */
const KEEPER_RUNTIME_FIELDS: readonly FieldSpec[] = [
  { key: 'leaseMs', labelKey: 'krLease', min: 15, max: 120, step: 5, factor: 0.001, unit: 's' },
  { key: 'maxInputEvents', labelKey: 'krInputEvents', min: 20, max: 200 },
  { key: 'maxOutputTokens', labelKey: 'krOutputTokens', min: 512, max: 8_192, step: 128, unit: 'tok' },
  { key: 'structuralDistanceK', labelKey: 'krFreshness', min: 4, max: 200 },
  { key: 'minRefreshMs', labelKey: 'krMinRefresh', min: 5, max: 300, step: 5, factor: 0.001, unit: 's' },
  { key: 'negativeCacheMs', labelKey: 'krFailureCache', min: 5, max: 600, step: 5, factor: 0.001, unit: 's' },
  { key: 'claimsBatchSize', labelKey: 'krClaimsBatch', min: 1, max: 50 },
  { key: 'claimsBatchMinutes', labelKey: 'krClaimsTimer', min: 1, max: 60, unit: 'min' },
] as const

/** Fold-shape limits (hard stays on the curve; target/cadence live here). */
const BUDGET_FIELDS: readonly FieldSpec[] = [
  { key: 'targetRatio', labelKey: 'foldTarget', min: 10, max: 100, step: 1, factor: 100, unit: '%' },
  { key: 'minFoldIntervalTurns', labelKey: 'foldInterval', min: 1, max: 20, step: 1, unit: 'turns' },
] as const

/** v2 compartment / facts appendix budgets. */
const COMPARTMENT_FIELDS: readonly FieldSpec[] = [
  { key: 'budgetRatio', labelKey: 'cmpBudget', min: 1, max: 50, step: 1, factor: 100, unit: '%' },
  { key: 'pasteKeepChars', labelKey: 'cmpPaste', min: 0, max: 20_000, step: 100, unit: 'ch' },
  { key: 'detReportChars', labelKey: 'cmpReport', min: 200, max: 20_000, step: 100, unit: 'ch' },
  { key: 'factsTokens', labelKey: 'cmpFacts', min: 200, max: 20_000, step: 100, unit: 'tok' },
] as const

/** v2 Keeper block/output budgets (derived from the soft limit). */
const KEEPER_BUDGET_FIELDS: readonly FieldSpec[] = [
  { key: 'blockRatio', labelKey: 'kbRatio', min: 1, max: 20, step: 1, factor: 100, unit: '%' },
  { key: 'blockMin', labelKey: 'kbMin', min: 0, max: 20_000, step: 100, unit: 'tok' },
  { key: 'blockMax', labelKey: 'kbMax', min: 0, max: 40_000, step: 500, unit: 'tok' },
  { key: 'outputFloorTokens', labelKey: 'kbOutputFloor', min: 0, max: 4_000, step: 50, unit: 'tok' },
  { key: 'maxOutputTokens', labelKey: 'kbMaxOutput', min: 512, max: 64_000, step: 500, unit: 'tok' },
] as const

/** Legacy summariser + tool-result pruner policy (moved from Orchestration). */
const LEGACY_FIELDS: readonly FieldSpec[] = [
  { key: 'thresholdRatio', labelKey: 'lcFireAt', min: 5, max: 100, step: 1, factor: 100, unit: '%' },
  { key: 'retainRatio', labelKey: 'lcKeepTail', min: 1, max: 99, step: 1, factor: 100, unit: '%' },
  { key: 'headroomTokens', labelKey: 'lcHeadroom', min: 1_024, max: 500_000, step: 1_024, unit: 'tok' },
  { key: 'retainTokens', labelKey: 'lcTailFloor', min: 0, max: 500_000, step: 512, unit: 'tok' },
  { key: 'pruneThresholdChars', labelKey: 'lcPruneAbove', min: 100, max: 200_000, step: 256, unit: 'ch' },
  { key: 'pruneHeadChars', labelKey: 'lcPruneHead', min: 0, max: 100_000, step: 128, unit: 'ch' },
  { key: 'pruneTailChars', labelKey: 'lcPruneTail', min: 0, max: 100_000, step: 128, unit: 'ch' },
] as const

/** Effective legacy-policy readout (moved from Orchestration). */
function PolicyReadout({ readout, t }: { readout: CompactionPolicyReadout; t: PropsLocale<'settings.context'>['t'] }) {
  const threshold = readout.thresholdTokens
  const retain = readout.retainTokens
  const numbers = threshold !== undefined && retain !== undefined
  return (
    <div className={css.readout}>
      <div className={css.readoutRoute}>
        <span className={css.readoutLabel}>{t('policyEffective')}</span>
        <span className={css.readoutValue}>{readout.route}</span>
      </div>
      {numbers ? (
        <div className={css.readoutLine}>
          {t('policyFiresAt', { tokens: (threshold ?? 0).toLocaleString() })}
          {' · '}{t('policyKeeps', { tokens: (retain ?? 0).toLocaleString() })}
          {readout.contextWindow !== undefined && (
            <span className={css.statusReason}>{t('policyWindow', { tokens: readout.contextWindow.toLocaleString() })}</span>
          )}
        </div>
      ) : (
        <div className={css.readoutLine}>{readout.problem ?? t('policyUnknown')}</div>
      )}
    </div>
  )
}

export function ContextSettings({
  t,
  modelT,
  directory,
  useCompactionPolicy,
  useCatalog,
  loadPolicyModels,
}: ContextSettingsProps) {
  const settings = useSyncExternalStore(subscribeContextSettings, getContextSettings)
  const write = useSyncExternalStore(subscribeContextWriteState, getContextWriteState) as ContextWriteState
  const [advanced, setAdvanced] = useState(false)
  const [rolesOpen, setRolesOpen] = useState(false)
  const [status, setStatus] = useState<EmbedderStatusView | undefined>(undefined)
  const [backfill, setBackfill] = useState<BackfillStatusView | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement>(null)
  const enabled = settings.engine === 'v2'
  const policy = useCompactionPolicy(snapshot => snapshot)
  const catalog = useCatalog(snapshot => snapshot)

  // Re-render a seat label when the shared group registry loads or changes.
  const groups = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)

  useEffect(() => {
    void refreshContextSettings()
    void ensureModelGroups()
    loadPolicyModels()
  }, [loadPolicyModels])

  useEffect(() => {
    let live = true
    // The settings shell keeps every section mounted (hidden) for instant
    // switching, so poll only while this section is actually painted and the
    // tab is visible — a background panel must not spend RPCs.
    let visible = false
    const read = (): void => {
      if (!live || !visible) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void fetchEmbedderStatus().then((next) => { if (live) setStatus(next) })
      void fetchBackfillStatus().then((next) => { if (live) setBackfill(next) })
    }
    const element = containerRef.current
    const observer = typeof IntersectionObserver !== 'undefined' && element !== null
      ? new IntersectionObserver((entries) => {
        visible = entries.some(entry => entry.isIntersecting)
        if (visible) read()
      })
      : undefined
    if (observer !== undefined && element !== null) observer.observe(element)
    else visible = true
    const onVisibility = (): void => { read() }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    const timer = setInterval(read, 10_000)
    return () => {
      live = false
      clearInterval(timer)
      observer?.disconnect()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const pickerDirectory = directory?.directory ?? GROUP_ONLY
  const pickerAvailable = directory?.available ?? true
  const pickerLoad = directory?.load ?? (() => {})

  const keeperGroup = groups.find(group => group.id === settings.keeperChain)
  const keeperHead = keeperGroup?.members[0]
  // Only a value that is neither a declared group nor a plain provider/model
  // pair cannot route. A declared selector group can resolve zero members until
  // the catalogue it matches has loaded — that is "resolving", not "missing",
  // and must never surface as `Missing: free`.
  const keeperMissing = settings.keeperChain.trim().length > 0
    && keeperGroup === undefined
    && parsePair(settings.keeperChain) === undefined
  const keeperCurrent: ContextModelRoute | null = keeperHead === undefined
    ? parsePair(settings.keeperChain) ?? null
    : { provider: keeperHead.provider, model: keeperHead.model, chain: settings.keeperChain }
  const summarizerChain = settings.summarizer?.chain
  const summarizerGroup = summarizerChain === undefined
    ? undefined
    : groups.find(group => group.id === summarizerChain)
  const summarizerHead = summarizerGroup?.members[0]
  const summarizerCurrent: ContextModelRoute | null = settings.summarizer === null
    ? null
    : summarizerHead === undefined
      ? settings.summarizer
      : {
        provider: summarizerHead.provider,
        model: summarizerHead.model,
        ...(settings.summarizer.chain === undefined ? {} : { chain: settings.summarizer.chain }),
      }

  const keeperOverride: ModelSelectOverride = {
    current: keeperCurrent,
    placeholder: t('keeperPlaceholder'),
    select: (selection) => {
      setKeeperChain(selection.chain ?? `${selection.provider}/${selection.model}`)
      return Promise.resolve(true)
    },
  }
  const summarizerOverride: ModelSelectOverride = {
    current: summarizerCurrent,
    placeholder: t('summarizerPlaceholder'),
    select: (selection) => {
      setSummarizerRoute({
        provider: selection.provider,
        model: selection.model,
        ...(selection.chain === undefined ? {} : { chain: selection.chain }),
      })
      return Promise.resolve(true)
    },
  }
  const copy = statusCopy(status?.status, t)

  // Curve markers: the routed conversation window and the Keeper route's
  // window, when the catalog discloses them.
  const markers = useMemo<CurveMarker[]>(() => {
    const models = compactionModels(catalog)
    const windowOf = (info: CompactionModelInfo | undefined): number | undefined => {
      if (info === undefined) return undefined
      const disclosed = info.contextWindowSource === 'default' ? undefined : info.contextWindow
      const input = info.maxInputTokensSource === 'default' ? undefined : info.maxInputTokens
      const value = disclosed === undefined
        ? input
        : input === undefined ? disclosed : Math.min(disclosed, input)
      return value !== undefined && value > 0 ? value : undefined
    }
    const next: CurveMarker[] = []
    if (policy.contextWindow !== undefined && policy.contextWindow > 0) {
      next.push({ label: t('curveMarkerSession'), window: policy.contextWindow })
    }
    if (keeperCurrent !== null) {
      const info = models.get(`${keeperCurrent.provider}/${keeperCurrent.model}`)
      const window = windowOf(info)
      if (window !== undefined) next.push({ label: t('curveMarkerKeeper'), window })
    }
    return next
  }, [catalog, policy.contextWindow, keeperCurrent, t])

  return (
    <div className={css.container} ref={containerRef}>
      <section className={css.group}>
        <div className={css.rows}>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('engineLabel')}</span>
              <span className={css.rowHint}>{t('engineHint')}</span>
            </div>
            <button
              type="button"
              className={`${css.toggle} ${enabled ? css.toggleOn : ''}`}
              onClick={() => { setContextEngine(enabled ? 'legacy' : 'v2') }}
              aria-pressed={enabled}
              aria-label={t('engineLabel')}
            >
              <span className={css.toggleKnob} />
            </button>
          </div>

        </div>
        {(write.saving || write.savedAt > 0 || write.failed) && (
          <div
            className={`${css.saveState} ${write.failed ? css.saveStateFailed : write.saving ? css.saveStateSaving : css.saveStateSaved}`}
            data-save-state={write.failed ? 'failed' : write.saving ? 'saving' : 'saved'}
            role="status"
            aria-live="polite"
          >
            {write.failed ? t('saveFailed') : write.saving ? t('saveSaving') : t('saveSaved')}
          </div>
        )}
        {enabled && (
          <BudgetCurve
            budget={{ ...settings.budget, exponent: settings.budget.exponent }}
            markers={markers}
            t={t}
            onChange={(edit) => { setBudgetCurve(edit) }}
            onCommit={() => { void flushContextWrites() }}
            onReset={() => { resetBudgetCurve() }}
          />
        )}
      </section>

      <section className={css.group}>
        <div className={css.groupHead}>
          <span className={css.groupTitle}>{t('modelsSection')}</span>
        </div>
        <div className={css.rows}>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('keeperLabel')}</span>
              <span className={css.rowHint}>{enabled ? t('keeperHint') : t('keeperLegacyHint')}</span>
              {keeperMissing && (
                <span className={css.rowHint} role="status" data-testid="keeper-missing">
                  {t('keeperMissing', { group: settings.keeperChain })}
                </span>
              )}
            </div>
            <div className={css.pickerRow}>
              <ModelSelect
                locked={false}
                available={pickerAvailable}
                sessionless
                directory={pickerDirectory}
                load={pickerLoad}
                select={() => Promise.resolve(true)}
                compact
                override={keeperOverride}
                t={modelT}
              />
            </div>
          </div>

          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('summarizerLabel')}</span>
              <span className={css.rowHint}>{enabled ? t('summarizerV2Hint') : t('summarizerHint')}</span>
            </div>
            <div className={css.pickerRow}>
              <ModelSelect
                locked={false}
                available={pickerAvailable}
                sessionless
                directory={pickerDirectory}
                load={pickerLoad}
                select={() => Promise.resolve(true)}
                compact
                override={summarizerOverride}
                t={modelT}
              />
            </div>
          </div>
        </div>
      </section>

      <section className={css.group}>
        <div className={css.groupHead}>
          <span className={css.groupTitle}>{t('searchSection')}</span>
        </div>
        <div className={css.rows}>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('embeddingsLabel')}</span>
              <span className={css.rowHint}>{t('embeddingsHint')}</span>
            </div>
            <select
              className={css.select}
              aria-label={t('embeddingsLabel')}
              value={settings.embeddingsTier}
              onChange={(event) => { setEmbeddingsTier(event.target.value as ContextEmbeddingTier) }}
            >
              <option value="auto">{t('embeddingsAuto')}</option>
              <option value="off">{t('embeddingsOff')}</option>
              <option value="light">{t('embeddingsLight')}</option>
              <option value="standard">{t('embeddingsStandard')}</option>
              <option value="quality">{t('embeddingsQuality')}</option>
            </select>
          </div>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('hintsLabel')}</span>
              <span className={css.rowHint}>{t('hintsHint')}</span>
            </div>
            <button
              type="button"
              className={`${css.toggle} ${settings.hintsEnabled ? css.toggleOn : ''}`}
              onClick={() => { setHintsEnabled(!settings.hintsEnabled) }}
              aria-pressed={settings.hintsEnabled}
              aria-label={t('hintsLabel')}
            >
              <span className={css.toggleKnob} />
            </button>
          </div>
        </div>
        <div className={css.statusLine}>
          <span className={`${css.dot} ${copy.dot}`} aria-hidden="true" />
          <span>{copy.label}</span>
          {settings.embeddingsTier === 'auto' && status?.decision !== undefined && (
            <span className={css.statusReason}>
              {t('statusDetected', { tier: status.decision.tier, reason: status.decision.reason })}
            </span>
          )}
          {status?.status?.modelId !== undefined && (
            <span className={css.statusReason}>
              {t('statusModel', { model: status.status.modelId, ram: Math.round(status.status.rssMB ?? 0) })}
            </span>
          )}
          {status === undefined && <span className={css.statusReason}>{t('statusUnavailable')}</span>}
          {backfill?.available === true && backfill.status !== undefined && backfill.status.eventsTotal > 0 && (
            <span className={css.statusReason} data-testid="backfill-status">{backfill.status.message}</span>
          )}
        </div>
      </section>

      <section className={css.group}>
        <div className={css.groupHead}>
          <span className={css.groupTitle}>{t('memorySection')}</span>
        </div>
        <div className={css.groupNote}>{t('memoryHint')}</div>
        <div className={css.rows}>
          <NumberField
            label={t('memTopKLabel')}
            value={settings.memory.retrieverTopK}
            min={1}
            max={50}
            onCommit={(display) => { setContextParam('memory', 'retrieverTopK', display) }}
          />
          <NumberField
            label={t('memCharsLabel')}
            value={settings.memory.retrieverCharBudget}
            min={200}
            max={200_000}
            step={100}
            unit="ch"
            onCommit={(display) => { setContextParam('memory', 'retrieverCharBudget', display) }}
          />
          <NumberField
            label={t('memItemCharsLabel')}
            value={settings.memory.retrieverItemChars}
            min={200}
            max={50_000}
            step={100}
            unit="ch"
            onCommit={(display) => { setContextParam('memory', 'retrieverItemChars', display) }}
          />
        </div>
      </section>

      <section className={css.group}>
        <div className={css.groupHead}>
          <span className={css.groupTitle}>{t('boardSection')}</span>
        </div>
        <div className={css.rows}>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('boardLabel')}</span>
              <span className={css.rowHint}>{t('boardHint')}</span>
            </div>
            <button
              type="button"
              className={`${css.toggle} ${settings.boardSubagentsWrite ? css.toggleOn : ''}`}
              onClick={() => { setBoardSubagentsWrite(!settings.boardSubagentsWrite) }}
              aria-pressed={settings.boardSubagentsWrite}
              aria-label={t('boardLabel')}
            >
              <span className={css.toggleKnob} />
            </button>
          </div>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('briefingEnabled')}</span>
              <span className={css.rowHint}>{t('briefingEnabledHint')}</span>
            </div>
            <button
              type="button"
              className={`${css.toggle} ${settings.briefing.enabled ? css.toggleOn : ''}`}
              onClick={() => { setBriefingEnabled(!settings.briefing.enabled) }}
              aria-pressed={settings.briefing.enabled}
              aria-label={t('briefingEnabled')}
            >
              <span className={css.toggleKnob} />
            </button>
          </div>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('briefingTokensLabel')}</span>
              <span className={css.rowHint}>{t('briefingTokensHint')}</span>
            </div>
            <div className={css.valueText}>
              <button
                type="button"
                className={`${css.toggle} ${settings.briefing.tokens === 0 ? css.toggleOn : ''}`}
                onClick={() => { setBriefingTokens(settings.briefing.tokens === 0 ? 6000 : 0) }}
                aria-pressed={settings.briefing.tokens === 0}
                aria-label={t('briefingAuto')}
              >
                <span className={css.toggleKnob} />
              </button>
              <span>{t('briefingAuto')}</span>
              {settings.briefing.tokens > 0 && (
                <NumberField
                  label={t('briefingTokensLabel')}
                  value={settings.briefing.tokens}
                  min={200}
                  max={32_000}
                  step={200}
                  unit="tok"
                  onCommit={(display) => { setBriefingTokens(display) }}
                />
              )}
            </div>
          </div>
          <div className={css.row}>
            <div className={css.rowLabel}>
              <span className={css.rowName}>{t('briefingRolesLabel')}</span>
              <span className={css.rowHint}>{t('briefingRolesHint')}</span>
            </div>
            <div className={css.valueText}>
              <button
                type="button"
                className={css.disclosure}
                onClick={() => { setRolesOpen(open => !open) }}
                aria-expanded={rolesOpen}
                aria-label={t('briefingRolesExpand', {
                  count: settings.briefing.roles === null ? BRIEFING_ROLE_IDS.length : settings.briefing.roles.length,
                  total: BRIEFING_ROLE_IDS.length,
                })}
              >
                <span className={css.chevron}>{rolesOpen ? '▾' : '▸'}</span>
                {t('briefingRolesSummary', {
                  count: settings.briefing.roles === null ? BRIEFING_ROLE_IDS.length : settings.briefing.roles.length,
                  total: BRIEFING_ROLE_IDS.length,
                })}
              </button>
            </div>
          </div>
          {rolesOpen && (
            <div className={css.rows} data-testid="briefing-roles">
              {BRIEFING_ROLE_IDS.map((role) => {
                const on = settings.briefing.roles === null || settings.briefing.roles.includes(role)
                const name = t(BRIEFING_ROLE_LABEL_KEYS[role] ?? 'briefingRolesLabel')
                return (
                  <div className={css.row} key={role}>
                    <div className={css.rowLabel}>
                      <span className={css.rowName}>{t('briefingRoleFor', { role: name })}</span>
                      <span className={css.rowHint}>{t('briefingRoleHint')}</span>
                    </div>
                    <button
                      type="button"
                      className={`${css.toggle} ${on ? css.toggleOn : ''}`}
                      onClick={() => { setBriefingRole(role, !on) }}
                      aria-pressed={on}
                      aria-label={t('briefingRoleFor', { role: name })}
                      title={t('briefingRoleFor', { role: name })}
                    >
                      <span className={css.toggleKnob} />
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>

      <button
        type="button"
        className={css.disclosure}
        onClick={() => { setAdvanced(open => !open) }}
        aria-expanded={advanced}
      >
        <span className={css.chevron}>{advanced ? '▾' : '▸'}</span>
        {t('advanced')}
      </button>

      {advanced && (
        <>
          <AdvancedGroup
            group="keeperRuntime"
            title={t('keeperRuntimeSection')}
            note={t('keeperRuntimeNote')}
            fields={KEEPER_RUNTIME_FIELDS}
            values={settings.keeperRuntime as unknown as Record<string, number>}
            t={t}
          />
          <AdvancedGroup
            group="keeperBudget"
            title={t('keeperBudgetSection')}
            note={t('keeperBudgetNote')}
            fields={KEEPER_BUDGET_FIELDS}
            values={settings.keeperBudget as unknown as Record<string, number>}
            t={t}
          />
          <AdvancedGroup
            group="budget"
            title={t('budgetSection')}
            note={t('budgetNote')}
            fields={BUDGET_FIELDS}
            values={settings.budget as unknown as Record<string, number>}
            t={t}
          />
          <AdvancedGroup
            group="compartments"
            title={t('compartmentsSection')}
            note={t('compartmentsNote')}
            fields={COMPARTMENT_FIELDS}
            values={settings.compartments as unknown as Record<string, number>}
            t={t}
          />
          <section className={css.group}>
            <div className={css.groupHead}>
              <span className={css.groupTitle}>{t('recallSection')}</span>
            </div>
            <div className={css.groupNote}>{t('recallNote')}</div>
            <div className={css.rows}>
              <NumberField
                label={t('recallHints')}
                value={settings.recallParams.hintCount}
                min={0}
                max={12}
                onCommit={(value) => { setRecallParam('hintCount', value) }}
              />
              <NumberField
                label={t('recallHintTokens')}
                value={settings.recallParams.hintTokens}
                min={64}
                max={4_000}
                step={50}
                unit="tok"
                onCommit={(value) => { setRecallParam('hintTokens', value) }}
              />
              <NumberField
                label={t('recallSnippet')}
                value={settings.recallParams.snippetChars}
                min={80}
                max={2_000}
                step={20}
                unit="ch"
                onCommit={(value) => { setRecallParam('snippetChars', value) }}
              />
            </div>
          </section>
          <AdvancedGroup
            group="compaction"
            title={t('legacySection')}
            note={t('legacyNote')}
            fields={LEGACY_FIELDS}
            values={settings.compaction as unknown as Record<string, number>}
            t={t}
          />
          <PolicyReadout readout={policy} t={t} />
        </>
      )}
    </div>
  )
}
