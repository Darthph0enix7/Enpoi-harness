import { useState, type ReactNode } from 'react'
import {
  IconCheckOutlineMedium, PermissionIconAutoReviewMedium, PermissionIconFullAccessMedium,
  PermissionIconReadOnlyMedium, PermissionIconWorkspaceWriteMedium, Sheet, useSheetPresentation,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { PresetOption } from '@deepseek-ai/dsh-permission-presets/client'
// Type-only: pulls the conversation-owned permission slot declaration and
// the standard session projection hook into this package's Client face.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PermissionCatalogState } from './catalog.ts'
import { PERMISSION_ACCESS_NS } from './locales.ts'
import {
  AUTO_REVIEW_PRESET as AUTO_REVIEW,
  displayPermissionPreset,
  FULL_ACCESS_PRESET as FULL_ACCESS,
} from './presentation.ts'
import css from './PermissionSelect.module.css'

/** The three-mode cycle: read-only → workspace-write → full access → read-only. */
const CYCLE: readonly string[] = ['read-only', 'workspace-write', FULL_ACCESS]

/* Permission glyphs follow currentColor so the trigger tints the shared
   product artwork with its own text color. */

const permissionGlyphs = new Map<string, ReactNode>([
  ['read-only', <PermissionIconReadOnlyMedium />],
  ['workspace-write', <PermissionIconWorkspaceWriteMedium />],
  [FULL_ACCESS, <PermissionIconFullAccessMedium />],
  [AUTO_REVIEW, <PermissionIconAutoReviewMedium />],
])

/** Glyph for a permission value; host-configured names outside the design set get none. */
function permissionGlyph(value: string): ReactNode | undefined {
  return permissionGlyphs.get(value)
}

function permissionLabel(
  value: string,
  name: string,
  t: PermissionSelectProps['t'],
): string {
  if (value === AUTO_REVIEW) return t('auto.label')
  return displayPermissionPreset(value, name, key => t(key))
}

function optionBadge(value: string, t: PermissionSelectProps['t']): string | undefined {
  return value === AUTO_REVIEW ? t('auto.badge') : undefined
}

/** Resolve locale-owned copy for the shipped Auto option; preserve host copy for other presets. */
function optionDescription(
  option: PresetOption,
  t: PermissionSelectProps['t'],
): string | undefined {
  return option.value === AUTO_REVIEW ? t('auto.description') : option.description
}

/** Business face injected by the permission package's slot registration. */
export interface PermissionSelectInjected {
  hooks: {
    /** One process catalog shared with the slash popup. */
    permissionCatalog: HostObservable<PermissionCatalogState>
  }
  /** Submit one current-session preset through the existing command writer. */
  select: (preset: string) => Promise<boolean>
}

/** Complete props derived from the conversation slot, injected hooks, and locale. */
export type PermissionSelectProps =
  PropsRuntime<'conversation.input.permission'>
  & InjectFace<PermissionSelectInjected>
  & PropsLocale<typeof PERMISSION_ACCESS_NS>

/**
 * Enpoi Harness: icon-only permission toggle. No menu, no confirmation popup —
 * clicking cycles read-only → workspace-write → full access → read-only.
 */
export function PermissionSelect({
  locked, select, usePermissionCatalog, useProjection, t,
}: PermissionSelectProps) {
  const sheetMode = useSheetPresentation()
  const [open, setOpen] = useState(false)
  const selection = useProjection('permissions')
  const catalog = usePermissionCatalog(state => state.value)

  if (selection === undefined || catalog === null) return null

  const currentValue = selection.currentValue
  const current = catalog.options.find(option => option.value === currentValue)
  const currentLabel = current === undefined
    ? permissionLabel(currentValue, currentValue, t)
    : permissionLabel(current.value, current.name, t)
  const currentBadge = optionBadge(currentValue, t)
  const currentAccessibleLabel = currentBadge === undefined ? currentLabel : `${currentLabel} ${currentBadge}`
  const glyph = permissionGlyph(currentValue)

  const cycle = (): void => {
    if (locked) return
    const index = CYCLE.indexOf(currentValue)
    const next = CYCLE[(index + 1) % CYCLE.length]
    if (next === undefined || next === currentValue) return
    void select(next).catch(() => false)
  }

  const trigger = (
    <button
      type="button"
      className={css.trigger}
      aria-label={t('mode', { name: currentAccessibleLabel })}
      aria-haspopup={sheetMode ? 'dialog' : undefined}
      aria-expanded={sheetMode ? open : undefined}
      title={current === undefined ? undefined : optionDescription(current, t)}
      disabled={locked}
      data-permission-trigger
      onClick={sheetMode ? () => { setOpen(true) } : cycle}
    >
      {glyph !== undefined && (
        <span className={css.triggerIcon} aria-hidden>{glyph}</span>
      )}
    </button>
  )

  // Phone: the icon trigger stays the current-value chip, and the presets open
  // as a sheet instead of cycling blindly through three modes.
  if (!sheetMode) return trigger

  return (
    <>
      {trigger}
      <Sheet
        open={open}
        onClose={() => { setOpen(false) }}
        title={t('sheet.title')}
        closeLabel={t('close')}
        surfaceId="ui-permission-presets:picker"
        contentClassName={css.sheetContent ?? ''}
      >
        <div className={css.sheetList} role="listbox" aria-label={t('sheet.title')}>
          {catalog.options.map((option) => {
            const label = permissionLabel(option.value, option.name, t)
            const badge = optionBadge(option.value, t)
            const selected = option.value === currentValue
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selected}
                className={selected ? `${css.sheetRow} ${css.sheetRowActive}` : css.sheetRow}
                onClick={() => {
                  setOpen(false)
                  if (selected) return
                  void select(option.value).catch(() => false)
                }}
              >
                <span className={css.sheetRowText}>
                  <span className={css.sheetRowLabel}>
                    {label}
                    {badge !== undefined && <span className={css.sheetRowBadge}>{badge}</span>}
                  </span>
                  {optionDescription(option, t) !== undefined && (
                    <span className={css.sheetRowDescription}>{optionDescription(option, t)}</span>
                  )}
                </span>
                {selected && <IconCheckOutlineMedium className={css.sheetRowCheck} />}
              </button>
            )
          })}
        </div>
      </Sheet>
    </>
  )
}
