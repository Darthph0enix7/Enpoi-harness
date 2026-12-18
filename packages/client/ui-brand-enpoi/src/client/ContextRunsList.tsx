/**
 * Presentational "Context runs" list for the session-header dropdown. One row
 * per compaction transaction: time,
 * trigger, route, duration, tokens and result; a click scrolls the transcript
 * to that context card.
 */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { scrollToContextCard, type ContextRunView } from './context-runs-client.ts'
import css from './ContextRuns.module.css'

/** The list's copy namespace. */
export type ContextRunsT = TranslateNS<'contextRuns'>

/** Trigger copy key per trigger class. */
const TRIGGER_LABEL = {
  soft: 'triggerSoft',
  hard: 'triggerHard',
  overflow: 'triggerOverflow',
  modelSwitch: 'triggerModelSwitch',
  manual: 'triggerManual',
  pressure: 'triggerPressure',
} as const

function clock(time: number): string {
  const date = new Date(time)
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
}

function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1).replace(/\.0$/u, '')}k`
  return String(value)
}

/** One list row. */
function RunRow({ run, t }: { run: ContextRunView; t: ContextRunsT }) {
  const triggerKey = TRIGGER_LABEL[run.trigger as keyof typeof TRIGGER_LABEL] ?? 'triggerPressure'
  const route = run.provider === undefined ? undefined : `${run.provider}/${run.model ?? ''}`
  const open = (): void => { scrollToContextCard(run.seq) }
  return (
    <button type="button" className={css.row} onClick={open} data-context-run={run.seq}>
      <span className={css.time}>{clock(run.time)}</span>
      <span className={css.trigger}>{t(triggerKey)}</span>
      <span className={`${css.result} ${run.ok ? css.ok : css.error}`}>{run.ok ? t('resultOk') : t('resultError')}</span>
      {run.keeper === true ? <span className={css.meta}>{t('metaKeeper', { model: route ?? t('keeperModelUnknown') })}</span> : <span className={css.meta}>{t('metaDeterministic')}</span>}
      {run.keeperFailure !== undefined && (
        <span className={`${css.meta} ${css.error}`} data-context-keeper-failure="true">
          {t('metaKeeperFailed', {
            model: run.keeperFailure.model ?? route ?? t('keeperModelUnknown'),
            reason: run.keeperFailure.reason,
          })}
        </span>
      )}
      {run.keeper !== true && route !== undefined && <span className={css.meta}>{route}</span>}
      {run.tokensBefore !== undefined && run.tokensAfter !== undefined && (
        <span className={css.meta}>{t('metaTokens', { before: tokens(run.tokensBefore), after: tokens(run.tokensAfter) })}</span>
      )}
      {run.durationMs !== undefined && (
        <span className={css.meta}>{t('metaDuration', { seconds: (run.durationMs / 1000).toFixed(1) })}</span>
      )}
      {run.compartments > 0 && (
        <span className={css.meta}>{t('metaCompartments', { count: run.compartments })}</span>
      )}
    </button>
  )
}

/** Render the run list, its empty/loading/error states, and the scroll action. */
export function ContextRunsList({
  runs,
  loading,
  error,
  t,
}: {
  runs: readonly ContextRunView[]
  loading: boolean
  error: boolean
  t: ContextRunsT
}) {
  if (loading) return <div className={css.state}>{t('loading')}</div>
  if (error) return <div className={css.state} role="alert">{t('error')}</div>
  if (runs.length === 0) return <div className={css.state}>{t('empty')}</div>
  return (
    <div className={css.list}>
      {runs.map(run => <RunRow key={run.compactionId} run={run} t={t} />)}
    </div>
  )
}
