/** Shared model fields and actions for both adapter catalog editors. */

import type { DragEvent, ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconDragHandleOutlineRegular,
  IconTrashOutlineRegular, Tooltip, useRowDragPreview,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { DeepSeekModelDraft } from './DeepSeekModelsEditor.tsx'
import type { ModelsKey } from './locales.ts'
import { ModelInputTypes } from './ModelInputTypes.tsx'
import { ModelReasoningEfforts } from './ModelReasoningEfforts.tsx'
import type { ModelRowOrder } from './useModelRows.ts'
import styles from './ModelsSection.module.css'

/** A capacity's editable text and adapter-specific inherited hint. */
interface CapacityInput {
  value: string
  placeholder: string
  onChange: (value: string) => void
  onBlur?: () => void
}

/** Days after a model's release date during which the row reads as new. */
const NEW_MODEL_WINDOW_DAYS = 90

/** Milliseconds in one day. */
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Whether the row's models.dev release date falls inside the new-model window.
 * A missing or unreadable date never reads as new, and a future date does not
 * either — it is not a release that happened.
 * @param model - the drafted row.
 * @returns whether the "new" marker shows.
 */
function isNewModel(model: DeepSeekModelDraft): boolean {
  const released = model['releaseDate']
  if (typeof released !== 'string') return false
  const at = Date.parse(`${released}T00:00:00Z`)
  if (Number.isNaN(at)) return false
  const age = Date.now() - at
  return age >= 0 && age <= NEW_MODEL_WINDOW_DAYS * DAY_MS
}

/**
 * Whether the row carries a request-wide price tier at or above 200K context
 * tokens, which is how models.dev publishes the higher price a model charges
 * for large requests.
 * @param model - the drafted row.
 * @returns whether the usage-tier marker shows.
 */
function hasUsageTier(model: DeepSeekModelDraft): boolean {
  const tiers = model['costTiers']
  if (!Array.isArray(tiers)) return false
  return tiers.some((tier) => {
    if (tier === null || typeof tier !== 'object') return false
    const above = (tier as { inputTokensAbove?: unknown }).inputTokensAbove
    return typeof above === 'number' && above >= 200_000
  })
}

/** Adapter-owned data and actions for one model row. */
interface ModelRowProps {
  model: DeepSeekModelDraft
  rowKey?: number
  position: number
  order?: ModelRowOrder
  inputField: 'inputModalities' | 'input'
  inputFallback?: readonly string[] | undefined
  inputLoading?: boolean
  /** Levels the row's `reasoningEfforts` may declare; absent or empty shows no reasoning control. */
  reasoningLevels?: readonly string[] | undefined
  /** Whether the route's protocol accepts only {@link reasoningLevels}, each sent under its own name. */
  reasoningLevelsOnly?: boolean | undefined
  expanded: boolean
  disabled: boolean
  t: (key: ModelsKey) => string
  contextWindow: CapacityInput
  maxTokens: CapacityInput
  onFieldChange: (field: 'id' | 'name', value: string | undefined) => void
  onIdBlur?: (value: string) => void
  onChange: (model: DeepSeekModelDraft) => void
  onToggle: () => void
  onRemove: () => void
}

function rowHalf(event: DragEvent<HTMLElement>): 'before' | 'after' {
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}

/**
 * Render model fields with the display name in the expanded area of narrow rows.
 * @param props - drafted fields and their owning editor's actions.
 * @returns one expandable model entry.
 */
export function ModelRow(props: ModelRowProps): ReactNode {
  const { model, position, t, disabled } = props
  const preview = useRowDragPreview(styles['modelDragPreview'] as string)
  const modelField = (field: 'id' | 'name') => (
    <label className={`${styles['modelField']} ${field === 'name' ? styles['modelName'] : ''}`}>
      {field === 'name'
        ? <span className={`${styles['modelFieldLabel']} ${styles['modelNameLabel']}`}>{t('modelName')}</span>
        : null}
      <input
        className={styles['input']}
        type="text"
        value={typeof model[field] === 'string' ? model[field] : ''}
        placeholder={t(field === 'id' ? 'modelId' : 'modelName')}
        aria-label={`${t(field === 'id' ? 'modelId' : 'modelName')} ${String(position)}`}
        disabled={disabled}
        onFocus={field === 'name' && !props.expanded ? props.onToggle : undefined}
        onChange={(event) => {
          const value = event.target.value
          props.onFieldChange(field, field === 'name' && value === '' ? undefined : value)
        }}
        onBlur={field === 'id' ? event => props.onIdBlur?.(event.target.value) : undefined}
      />
    </label>
  )
  const isDeprecated = model['deprecated'] === true
  const isNew = isNewModel(model)
  const isUsageTier = hasUsageTier(model)
  const hasBadges = isDeprecated || isNew || isUsageTier
  return (
    <div
      className={styles['modelEntry']}
      data-row-key={props.rowKey}
      data-dragging={props.order?.dragging || undefined}
      data-drop-target={props.order?.dragging ? undefined : props.order?.target}
      onDragOver={(event) => {
        if (!props.order?.canDrop) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        props.order.onOver(rowHalf(event))
      }}
      onDragLeave={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
        props.order?.onLeave()
      }}
      onDrop={(event) => {
        if (!props.order?.canDrop) return
        event.preventDefault()
        props.order.onDrop(rowHalf(event))
      }}
    >
      <div
        className={styles['modelRow']}
        data-expanded={props.expanded || undefined}
        data-release-date={typeof model['releaseDate'] === 'string' ? model['releaseDate'] : undefined}
        data-cost-tiers={Array.isArray(model['costTiers']) ? JSON.stringify(model['costTiers']) : undefined}
      >
        <Tooltip label={t('reorderModelHelp')} portal>
          <button
            type="button"
            className={`${styles['iconButton']} ${styles['modelDragHandle']}`}
            aria-label={`${t('reorderModel')} ${String(position)}`}
            aria-keyshortcuts="ArrowUp ArrowDown"
            aria-description={t('reorderModelHelp')}
            disabled={disabled || props.order === undefined}
            draggable={!disabled && props.order !== undefined}
            onDragStart={(event) => {
              if (props.order === undefined) return
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('application/x-dsh-model-order', String(position))
              props.order.onStart()
              preview.start(event, event.currentTarget.closest('[data-row-key]') as HTMLElement)
            }}
            onDragEnd={() => { if (preview.clear()) props.order?.onEnd() }}
            onKeyDown={(event) => {
              if (props.order === undefined || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
              event.preventDefault()
              event.stopPropagation()
              props.order.onMove(event.key === 'ArrowUp' ? -1 : 1)
            }}
          >
            <IconDragHandleOutlineRegular size={14} />
          </button>
        </Tooltip>
        {modelField('id')}
        <button
          type="button"
          className={styles['iconButton']}
          aria-label={`${t('modelAdvanced')} ${String(position)}`}
          aria-expanded={props.expanded}
          title={t('modelAdvanced')}
          onClick={(event) => { event.currentTarget.focus(); props.onToggle() }}
        >
          {props.expanded ? <IconChevronDownOutlineRegular /> : <IconChevronRightOutlineRegular />}
        </button>
        <button
          type="button"
          className={`${styles['iconButton']} ${styles['iconButtonDanger']}`}
          aria-label={`${t('removeModel')} ${String(position)}`}
          title={t('removeModel')}
          disabled={disabled}
          onClick={props.onRemove}
        >
          <IconTrashOutlineRegular size={14} />
        </button>
        {modelField('name')}
        {hasBadges
          ? (
            <span className={styles['modelBadges']}>
              {isDeprecated
                ? (
                  <span
                    className={styles['modelBadge']}
                    data-model-badge="deprecated"
                    title={t('modelDeprecatedHint')}
                  >
                    {t('modelDeprecatedBadge')}
                  </span>
                )
                : null}
              {isNew
                ? <span className={styles['modelBadge']} data-model-badge="new">{t('modelNewBadge')}</span>
                : null}
              {isUsageTier
                ? (
                  <span
                    className={styles['modelBadge']}
                    data-model-badge="usage-tier"
                    title={t('modelTieredPricingHint')}
                  >
                    {t('modelTieredPricingBadge')}
                  </span>
                )
                : null}
            </span>
          )
          : null}
        {props.expanded
          ? (
            <div className={styles['modelAdvanced']}>
              {(['contextWindow', 'maxTokens'] as const).map(field => (
                <label className={styles['modelField']} key={field}>
                  <span className={styles['modelFieldLabel']}>{t(field)}</span>
                  <input
                    className={styles['input']}
                    type="text"
                    inputMode="numeric"
                    value={props[field].value}
                    placeholder={props[field].placeholder}
                    aria-label={`${t(field)} ${String(position)}`}
                    disabled={disabled}
                    onChange={(event) => { props[field].onChange(event.target.value) }}
                    onBlur={props[field].onBlur}
                  />
                </label>
              ))}
              <ModelInputTypes
                model={model} field={props.inputField} position={position}
                fallback={props.inputFallback} disabled={disabled || props.inputLoading === true} t={t} onChange={props.onChange}
              />
              {props.reasoningLevels !== undefined && props.reasoningLevels.length > 0
                ? (
                  <ModelReasoningEfforts
                    model={model} levels={props.reasoningLevels} levelsOnly={props.reasoningLevelsOnly === true}
                    position={position} disabled={disabled} t={t} onChange={props.onChange}
                  />
                )
                : null}
            </div>
          )
          : null}
      </div>
    </div>
  )
}
