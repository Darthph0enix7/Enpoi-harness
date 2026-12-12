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
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ModelSelect, ensureModelGroups, getModelGroupsSnapshot, subscribeModelGroups, type ModelDirectoryState, type ModelSelectOverride } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HostObservable, InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CompactionPolicyReadout } from './compaction-policy.ts'
import type { ContextSettingsKey } from './context-locales.ts'
import {
  SOFT_ANCHOR_WINDOW,
  SOFT_LIMIT_MAX,
  SOFT_LIMIT_MIN,
  fetchBackfillStatus,
  fetchEmbedderStatus,
  getContextSettings,
  refreshContextSettings,
  resetContextGroup,
  resetSoftLimit,
  setBoardSubagentsWrite,
  setContextEngine,
  setContextParam,
  setEmbeddingsTier,
  setHintsEnabled,
  setKeeperChain,
  setSoftLimitTokens,
  setSummarizerRoute,
  subscribeContextSettings,
  type ContextEmbeddingTier,
  type ContextModelRoute,
  type ContextParamGroup,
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
  hooks: { compactionPolicy: HostObservable<CompactionPolicyReadout> }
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

/** The soft-limit share at one window, using the live budget curve settings. */
function softAt(settings: ReturnType<typeof getContextSettings>, window: number): number {
  const { rMax, rMin, w0, w1 } = settings.budget
  if (w1 <= w0) return Math.round(window * rMax)
  const progress = Math.min(1, Math.max(0, Math.log2(window / w0) / Math.log2(w1 / w0)))
  return Math.round(window * (rMax - (rMax - rMin) * progress))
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
  { key: 'maxOutputTokens', labelKey: 'krOutputTokens', min: 512, max: 4_096, step: 128, unit: 'tok' },
  { key: 'structuralDistanceK', labelKey: 'krFreshness', min: 4, max: 200 },
  { key: 'minRefreshMs', labelKey: 'krMinRefresh', min: 5, max: 300, step: 5, factor: 0.001, unit: 's' },
  { key: 'negativeCacheMs', labelKey: 'krFailureCache', min: 5, max: 600, step: 5, factor: 0.001, unit: 's' },
  { key: 'claimsBatchSize', labelKey: 'krClaimsBatch', min: 1, max: 50 },
  { key: 'claimsBatchMinutes', labelKey: 'krClaimsTimer', min: 1, max: 60, unit: 'min' },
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
  loadPolicyModels,
}: ContextSettingsProps) {
  const settings = useSyncExternalStore(subscribeContextSettings, getContextSettings)
  const [advanced, setAdvanced] = useState(false)
  const [status, setStatus] = useState<EmbedderStatusView | undefined>(undefined)
  const [backfill, setBackfill] = useState<BackfillStatusView | undefined>(undefined)
  const [softDraft, setSoftDraft] = useState<string | null>(null)
  const enabled = settings.engine === 'v2'
  const policy = useCompactionPolicy(snapshot => snapshot)

  // Re-render a seat label when the shared group registry loads or changes.
  const groups = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)

  useEffect(() => {
    void refreshContextSettings()
    void ensureModelGroups()
    loadPolicyModels()
  }, [loadPolicyModels])

  useEffect(() => {
    let live = true
    const read = (): void => {
      void fetchEmbedderStatus().then((next) => { if (live) setStatus(next) })
      void fetchBackfillStatus().then((next) => { if (live) setBackfill(next) })
    }
    read()
    const timer = setInterval(read, 5_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  const pickerDirectory = directory?.directory ?? GROUP_ONLY
  const pickerAvailable = directory?.available ?? true
  const pickerLoad = directory?.load ?? (() => {})
  const soft = useMemo(() => softAt(settings, SOFT_ANCHOR_WINDOW), [settings.budget])
  const softShown = softDraft ?? String(soft)

  const keeperGroup = groups.find(group => group.id === settings.keeperChain)
  const keeperHead = keeperGroup?.members[0]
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

  const commitSoft = (): void => {
    if (softDraft === null) return
    const raw = Number(softDraft)
    setSoftDraft(null)
    if (!Number.isFinite(raw)) return
    setSoftLimitTokens(Math.min(SOFT_LIMIT_MAX, Math.max(SOFT_LIMIT_MIN, raw)))
  }

  return (
    <div className={css.container}>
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

          {enabled && (
            <div className={css.row}>
              <div className={css.rowLabel}>
                <span className={css.rowName}>{t('softLimitLabel')}</span>
                <span className={css.rowHint}>{t('softLimitHint')}</span>
              </div>
              <div className={css.numWrap}>
                <input
                  type="number"
                  className={css.numInput}
                  aria-label={t('softLimitLabel')}
                  value={softShown}
                  min={SOFT_LIMIT_MIN}
                  max={SOFT_LIMIT_MAX}
                  step={1_024}
                  onChange={(event) => { setSoftDraft(event.target.value) }}
                  onBlur={commitSoft}
                  onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
                />
                <span className={css.numFmt}>{t('softLimitUnit')}</span>
                <button
                  type="button"
                  className={css.resetBtn}
                  onClick={() => { setSoftDraft(null); resetSoftLimit() }}
                  title={t('softLimitReset')}
                  aria-label={t('softLimitReset')}
                >
                  ↺
                </button>
              </div>
            </div>
          )}
        </div>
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
            max={20}
            onCommit={(display) => { setContextParam('memory', 'retrieverTopK', display) }}
          />
          <NumberField
            label={t('memCharsLabel')}
            value={settings.memory.retrieverCharBudget}
            min={200}
            max={4_000}
            step={100}
            unit="ch"
            onCommit={(display) => { setContextParam('memory', 'retrieverCharBudget', display) }}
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
