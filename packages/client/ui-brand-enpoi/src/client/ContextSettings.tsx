/**
 * Settings → Context. One primary switch for the v2 engine and a collapsed
 * Advanced card with only the few values an operator actually tunes: the soft
 * limit readout, the Keeper model group, the embedding tier plus its live
 * status line, search hints and subagent board writes.
 *
 * The section is deliberately small: the engine switch and Advanced, nothing
 * else. Every control writes one fenced settings leaf (context-store.ts), so a
 * change is visible to the host on the next model step without a restart.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { ModelSelect, ensureModelGroups, getModelGroupsSnapshot, subscribeModelGroups, type ModelDirectoryState, type ModelSelectOverride } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import {
  fetchEmbedderStatus,
  getContextSettings,
  refreshContextSettings,
  setBoardSubagentsWrite,
  setContextEngine,
  setEmbeddingsTier,
  setHintsEnabled,
  setKeeperChain,
  subscribeContextSettings,
  type ContextEmbeddingTier,
  type EmbedderStatusView,
} from './context-store.ts'
import css from './ContextSettings.module.css'

/** Injected model-group picker translator (the shared picker's own chrome). */
export interface ContextSettingsInjected {
  modelT: TranslateNS<'model'>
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

/** Compact thousands for the soft-limit readout. */
function compactTokens(value: number): string {
  return value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value)
}

/** The soft-limit share at one window, using the live budget curve settings. */
function softAt(settings: ReturnType<typeof getContextSettings>, window: number): number {
  const { rMax, rMin, w0, w1 } = settings.budget
  if (w1 <= w0) return Math.round(window * rMax)
  const progress = Math.min(1, Math.max(0, Math.log2(window / w0) / Math.log2(w1 / w0)))
  return Math.round(window * (rMax - (rMax - rMin) * progress))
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

export function ContextSettings({ t, modelT }: ContextSettingsProps) {
  const settings = useSyncExternalStore(subscribeContextSettings, getContextSettings)
  const [advanced, setAdvanced] = useState(false)
  const [status, setStatus] = useState<EmbedderStatusView | undefined>(undefined)
  const enabled = settings.engine === 'v2'

  // Re-render the keeper group label when the shared group registry loads or
  // changes (the registry is a module-level store, not a React context).
  const groups = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)

  useEffect(() => {
    void refreshContextSettings()
    void ensureModelGroups()
  }, [])

  // The embedder lifecycle is a host read (ctx.embedder.status). It is polled
  // only while the Advanced card is open, so a closed section costs nothing.
  useEffect(() => {
    if (!advanced) return
    let live = true
    const read = (): void => {
      void fetchEmbedderStatus().then((next) => { if (live) setStatus(next) })
    }
    read()
    const timer = setInterval(read, 5_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [advanced])

  const soft = useMemo(() => compactTokens(softAt(settings, 1_048_576)), [settings.budget])
  const keeperGroup = groups.find(group => group.id === settings.keeperChain)
  const keeperHead = keeperGroup?.members[0]
  const keeperOverride: ModelSelectOverride = {
    current: keeperHead === undefined
      ? null
      : { provider: keeperHead.provider, model: keeperHead.model, chain: settings.keeperChain },
    placeholder: t('keeperPlaceholder'),
    select: (selection) => {
      if (selection.chain === undefined) return Promise.resolve(false)
      setKeeperChain(selection.chain)
      return Promise.resolve(true)
    },
  }
  const copy = statusCopy(status?.status, t)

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
        </div>
      </section>

      {enabled && (
        <>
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
            <section className={css.group}>
              <div className={css.rows}>
                <div className={css.row}>
                  <div className={css.rowLabel}>
                    <span className={css.rowName}>{t('softLimitLabel')}</span>
                    <span className={css.rowHint}>{t('softLimitHint')}</span>
                  </div>
                  <span className={css.valueText}>{soft}</span>
                </div>

                <div className={css.row}>
                  <div className={css.rowLabel}>
                    <span className={css.rowName}>{t('keeperLabel')}</span>
                    <span className={css.rowHint}>{t('keeperHint')}</span>
                  </div>
                  <div className={css.pickerRow}>
                    <ModelSelect
                      locked={false}
                      available
                      sessionless
                      directory={GROUP_ONLY}
                      load={() => {}}
                      select={() => Promise.resolve(true)}
                      compact
                      override={keeperOverride}
                      t={modelT}
                    />
                  </div>
                </div>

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
              </div>

              <div className={css.rows}>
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
          )}
        </>
      )}
    </div>
  )
}
