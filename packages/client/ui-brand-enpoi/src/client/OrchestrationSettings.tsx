/**
 * Orchestration settings section (doc 38) — every tunable orchestration
 * parameter as a Settings-page control. Glass theme, minimalistic monochrome
 * icons, 0ms optimistic updates, hot-swapped by the backend resolvers.
 */
import { useSyncExternalStore, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  getOrchestrationParams,
  subscribeOrchestrationParams,
  setOrchestrationParam,
  resetOrchestrationGroup,
  type OrchestrationParams,
} from './params-store.ts'
import type { BrandEnpoiKey, BrandT } from './locales.ts'
import css from './OrchestrationSettings.module.css'

export type OrchestrationSettingsProps =
  & { close: () => void }
  & PropsLocale<'brandEnpoi'>

/** Minimalistic monochrome stroke icons (currentColor, 1.2-1.3 stroke). */
function Icon({ d, size = 13 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

const ICONS = {
  council: 'M3 13V8m3 5V5m3 8V3m3 10V7',
  keeper: 'M8 2l1.5 4.5H14l-3.5 2.8L11.8 14 8 11.2 4.2 14l1.3-4.7L2 6.5h4.5z',
  compaction: 'M3 3h10v10H3zM3 6h10M3 10h4m2 2v3m0 0l-1.5-1.5M9 15l1.5-1.5',
  memory: 'M3 3h10v10H3zM6 6h4M6 9h4',
  oracle: 'M8 3a5 5 0 100 10A5 5 0 008 3z',
  reset: 'M13 8a5 5 0 11-1.5-3.5M13 2v3h-3',
}

interface ParamRow {
  key: string
  labelKey: BrandEnpoiKey
  hintKey: BrandEnpoiKey
  /** Boolean toggle row (no min/max). */
  bool?: boolean
  min?: number
  max?: number
  step?: number
  format?: (v: number) => string
}

const COUNCIL_ROWS: ParamRow[] = [
  { key: 'maxDebateTokens', labelKey: 'orchLabelMaxDebateTokens', hintKey: 'orchHintMaxDebateTokens', min: 20_000, max: 500_000, step: 10_000, format: v => `${(v / 1000).toLocaleString()}k` },
  { key: 'defaultMaxRounds', labelKey: 'orchLabelMaxRounds', hintKey: 'orchHintMaxRounds', min: 1, max: 12 },
  { key: 'defaultHideLimit', labelKey: 'orchLabelHideRoundLimits', hintKey: 'orchHintHideRoundLimits', bool: true },
  { key: 'quorumFraction', labelKey: 'orchLabelQuorum', hintKey: 'orchHintQuorum', min: 0.5, max: 1, step: 0.05, format: v => `${Math.round(v * 100)}%` },
  { key: 'debaterTimeoutMs', labelKey: 'orchLabelDebaterTimeout', hintKey: 'orchHintDebaterTimeout', min: 10_000, max: 180_000, step: 5_000, format: v => `${Math.round(v / 1000)}s` },
  { key: 'debaterRetryCount', labelKey: 'orchLabelRetries', hintKey: 'orchHintRetries', min: 0, max: 3 },
  { key: 'consensusThreshold', labelKey: 'orchLabelConsensus', hintKey: 'orchHintConsensus', min: 0.5, max: 1, step: 0.05, format: v => v.toFixed(2) },
  { key: 'plateauDeltaThreshold', labelKey: 'orchLabelPlateauDelta', hintKey: 'orchHintPlateauDelta', min: 0.01, max: 0.2, step: 0.01, format: v => v.toFixed(2) },
]

const ORACLE_ROWS: ParamRow[] = [
  { key: 'timeoutMs', labelKey: 'orchLabelConsultationTimeout', hintKey: 'orchHintConsultationTimeout', min: 30_000, max: 300_000, step: 10_000, format: v => `${Math.round(v / 1000)}s` },
]

const SUBAGENT_ROWS: ParamRow[] = [
  { key: 'maxDepth', labelKey: 'orchLabelSubagentDepth', hintKey: 'orchHintSubagentDepth', min: 0, max: 8 },
  { key: 'maxActive', labelKey: 'orchLabelSubagentActive', hintKey: 'orchHintSubagentActive', min: 1, max: 64 },
  { key: 'stallTimeoutSec', labelKey: 'orchLabelSubagentStall', hintKey: 'orchHintSubagentStall', min: 0, max: 86_400, step: 60, format: v => v === 0 ? 'off' : `${Math.round(v / 60)}m` },
  { key: 'settlementReportMaxChars', labelKey: 'orchLabelSubagentReport', hintKey: 'orchHintSubagentReport', min: 256, max: 1_000_000, step: 500 },
  { key: 'settlementReportMaxImages', labelKey: 'orchLabelSubagentImages', hintKey: 'orchHintSubagentImages', min: 1, max: 32 },
  { key: 'settlementReportHardMaxChars', labelKey: 'orchLabelSubagentHard', hintKey: 'orchHintSubagentHard', min: 256, max: 1_000_000, step: 5_000 },
  { key: 'settlementReportOutlineMaxChars', labelKey: 'orchLabelSubagentOutline', hintKey: 'orchHintSubagentOutline', min: 0, max: 100_000, step: 100 },
  { key: 'settlementSpillMaxLineChars', labelKey: 'orchLabelSubagentSpillLine', hintKey: 'orchHintSubagentSpillLine', min: 1, max: 100_000, step: 100 },
  { key: 'settlementSpillTimeoutMs', labelKey: 'orchLabelSubagentSpillTimeout', hintKey: 'orchHintSubagentSpillTimeout', min: 1, max: 600_000, step: 500 },
]

function Group({
  id,
  title,
  icon,
  rows,
  params,
  onReset,
  note,
  footer,
  t,
}: {
  id: keyof OrchestrationParams
  title: string
  icon: string
  rows: ParamRow[]
  params: OrchestrationParams
  onReset: () => void
  /** Optional one-line explanation under the header. */
  note?: string
  /** Optional extra content under the rows. */
  footer?: React.ReactNode
  /** Package copy translate for row labels, hints, and the toggle title. */
  t: BrandT
}) {
  const group = params[id] as Record<string, number | boolean>
  return (
    <section className={css.group}>
      <div className={css.groupHead}>
        <span className={css.groupIcon}><Icon d={icon} /></span>
        <span className={css.groupTitle}>{title}</span>
        <button type="button" className={css.resetBtn} onClick={onReset} title={t('orchResetTitle')}>
          <Icon d={ICONS.reset} size={11} />
        </button>
      </div>
      {note !== undefined && <div className={css.groupNote}>{note}</div>}
      <div className={css.rows}>
        {rows.map((row) => {
          const value = group[row.key]
          const isBool = row.bool === true || typeof value === 'boolean'
          return (
            <div className={css.row} key={row.key}>
              <div className={css.rowLabel}>
                <span className={css.rowName}>{t(row.labelKey)}</span>
                <span className={css.rowHint}>{t(row.hintKey)}</span>
              </div>
              {isBool ? (
                <button
                  type="button"
                  className={`${css.toggle} ${value ? css.toggleOn : ''}`}
                  onClick={() => setOrchestrationParam(id, row.key, !value)}
                  aria-pressed={value === true}
                  title={value === true ? t('orchToggleOn') : t('orchToggleOff')}
                >
                  <span className={css.toggleKnob} />
                </button>
              ) : (
                <NumberRow id={id} row={row} value={typeof value === 'number' ? value : 0} />
              )}
            </div>
          )
        })}
      </div>
      {footer}
    </section>
  )
}

/** Number row with local draft — persists on blur/Enter (no per-keystroke writes). */
function NumberRow({ id, row, value }: { id: keyof OrchestrationParams; row: ParamRow; value: number }) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    const raw = Number(draft)
    setDraft(null)
    if (Number.isNaN(raw)) return
    const clamped = Math.min(row.max ?? raw, Math.max(row.min ?? raw, raw))
    setOrchestrationParam(id, row.key, clamped)
  }
  return (
    <div className={css.numWrap}>
      <input
        type="number"
        className={css.numInput}
        value={draft ?? value}
        min={row.min}
        max={row.max}
        step={row.step ?? 1}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.currentTarget.blur()
          }
        }}
      />
      {row.format !== undefined && (
        <span className={css.numFmt}>{row.format(value)}</span>
      )}
    </div>
  )
}

/** The Orchestration settings section — registered as `settings.section` id 'orchestration'. */
export function OrchestrationSettings({
  t,
}: OrchestrationSettingsProps): React.ReactNode {
  const params = useSyncExternalStore(subscribeOrchestrationParams, getOrchestrationParams)
  return (
    <div className={css.container}>
      <div className={css.intro}>
        <span className={css.introIcon}><Icon d="M8 2l1.5 4.5H14l-3.5 2.8L11.8 14 8 11.2 4.2 14l1.3-4.7L2 6.5h4.5z" size={14} /></span>
        <span>{t('orchIntro')}</span>
      </div>
      <Group id="council" title={t('orchGroupCouncil')} icon={ICONS.council} rows={COUNCIL_ROWS} params={params} t={t}
        onReset={() => resetOrchestrationGroup('council')} />
      <Group id="oracle" title={t('orchGroupOracle')} icon={ICONS.oracle} rows={ORACLE_ROWS} params={params} t={t}
        onReset={() => resetOrchestrationGroup('oracle')} />
      <Group id="subagents" title={t('orchGroupSubagents')} icon={ICONS.council} rows={SUBAGENT_ROWS} params={params} t={t}
        note={t('orchSubagentsNote')} onReset={() => resetOrchestrationGroup('subagents')} />
    </div>
  )
}
