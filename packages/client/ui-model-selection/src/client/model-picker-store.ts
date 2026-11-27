/** Browser cache and same-window bridge for every mounted model picker. */
import type { Context } from '@deepseek-ai/cordis'
import {
  applyPickerEdit, decodePickerPreferences, ModelPickerPreferences, PICKER_SETTINGS_NAMESPACE,
  type ModelRef, type PickerEdit, type PickerPreferences,
} from './model-picker-preferences.ts'

const KEY_FAVORITES = 'dsh_model_favorites_v2'
const KEY_RECENTS = 'dsh_model_recents_v2'
const KEY_PROVIDER_ORDER = 'dsh_provider_order_v2'
const KEY_COLLAPSED_GROUPS = 'dsh_collapsed_groups_v2'

const PICKER_PREFERENCES_REQUEST = 'dsh:model-picker-prefs-request'
/** Browser notification shared with local model preference writers. */
export const PICKER_PREFERENCES_CHANGED = 'dsh:model-picker-prefs-changed'

type PreferenceRequest = CustomEvent<{ edit?: PickerEdit; snapshot?: PickerPreferences }>

function safeGetJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch (_error) {
    return fallback
  }
}

function safeSetJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch (_error) {
    // Storage disabled or quota exceeded; the in-flight view stays usable.
  }
}

function readCache(): PickerPreferences {
  return decodePickerPreferences({
    favorites: safeGetJson(KEY_FAVORITES, null),
    providerOrder: safeGetJson(KEY_PROVIDER_ORDER, null),
  })
}

function writeCache(value: PickerPreferences): void {
  safeSetJson(KEY_FAVORITES, value.favorites)
  safeSetJson(KEY_PROVIDER_ORDER, value.providerOrder)
}

function changed(): void {
  window.dispatchEvent(new CustomEvent(PICKER_PREFERENCES_CHANGED))
}

/**
 * Connect the existing picker surfaces to one synchronizer for this plugin lifetime.
 * @param ctx - Client context with the generated settings Remote.
 * @returns the disposer for the browser bridge and Remote subscriptions.
 */
export function mountPickerPreferences(ctx: Context): () => void {
  const prefs = new ModelPickerPreferences(ctx.remote.settings, { read: readCache, write: writeCache, changed })
  const onRequest = (event: Event): void => {
    const { detail } = event as PreferenceRequest
    if (detail.edit !== undefined) prefs.edit(detail.edit)
    detail.snapshot = prefs.getSnapshot()
  }
  window.addEventListener(PICKER_PREFERENCES_REQUEST, onRequest)
  const offSettings = ctx.remote.$on('settings/document-updated', (ns, revision) => {
    if (ns === PICKER_SETTINGS_NAMESPACE) prefs.refresh(revision)
  })
  const offReset = ctx.on('connection/reset', () => { prefs.reset() })
  prefs.refresh()
  return () => {
    offReset()
    offSettings()
    window.removeEventListener(PICKER_PREFERENCES_REQUEST, onRequest)
    prefs.dispose()
  }
}

/** @returns the current view, including local edits not yet confirmed by the Host. */
export function getPickerPreferences(): PickerPreferences {
  const detail: PreferenceRequest['detail'] = {}
  window.dispatchEvent(new CustomEvent(PICKER_PREFERENCES_REQUEST, { detail }))
  return detail.snapshot ?? readCache()
}

/**
 * Request one edit; without an active Settings Remote the picker stays local.
 * @param edit - the membership or move requested by the user.
 */
export function editPickerPreferences(edit: PickerEdit): void {
  const detail: PreferenceRequest['detail'] = { edit }
  window.dispatchEvent(new CustomEvent(PICKER_PREFERENCES_REQUEST, { detail }))
  if (detail.snapshot !== undefined) return
  const base = readCache()
  const next = applyPickerEdit(base, edit)
  if (next !== base) {
    writeCache(next)
    changed()
  }
}

/** Get recent models list (up to 6). */
export function getRecentModels(): ModelRef[] {
  return safeGetJson<ModelRef[]>(KEY_RECENTS, [])
}

/** Record a recent model usage. */
export function recordRecentModel(provider: string, modelId: string): void {
  let recents = safeGetJson<ModelRef[]>(KEY_RECENTS, [])
  recents = recents.filter(r => !(r.provider === provider && r.modelId === modelId))
  recents.unshift({ provider, modelId })
  if (recents.length > 6) recents = recents.slice(0, 6)
  safeSetJson(KEY_RECENTS, recents)
  changed()
}

/** Toggle group collapse state. */
export function toggleGroupCollapsed(groupId: string): boolean {
  const collapsed = safeGetJson<string[]>(KEY_COLLAPSED_GROUPS, [])
  const idx = collapsed.indexOf(groupId)
  let isNowCollapsed = false
  if (idx >= 0) {
    collapsed.splice(idx, 1)
    isNowCollapsed = false
  } else {
    collapsed.push(groupId)
    isNowCollapsed = true
  }
  safeSetJson(KEY_COLLAPSED_GROUPS, collapsed)
  changed()
  return isNowCollapsed
}

/** Catalog facts a picker row renders as capability tags. */
export interface ModelContextTarget {
  id: string
  contextWindow?: number | undefined
  /** Provenance of `contextWindow`; `default` names a route fallback, not a disclosed capacity. */
  contextWindowSource?: 'configured' | 'discovered' | 'installed' | 'default' | undefined
  maxInputTokens?: number | undefined
  /** Provenance of `maxInputTokens`; `default` names a route fallback, not a disclosed capacity. */
  maxInputTokensSource?: 'configured' | 'discovered' | 'installed' | 'default' | undefined
  context?: { contextWindow?: number | undefined; maxInputTokens?: number | undefined } | undefined
  maxTokens?: number | undefined
  /** Whether the catalog could not verify this row's facts. */
  unverified?: boolean | undefined
  /** Effective request input modalities; absent means unknown. */
  inputModalities?: readonly string[] | undefined
  /** Advertised input modalities, including tokens no native request encoding sends. */
  advertisedInputModalities?: readonly string[] | undefined
}

/**
 * Resolve context window size in tokens from disclosed catalog fields only;
 * falls back to disclosed prompt-input cap (`maxInputTokens`) when combined
 * context window is omitted (e.g. Anthropic / Gemini endpoints); an undisclosed
 * window returns 0 so the picker renders no capacity.
 * @param model - catalog row whose context capacity is displayed.
 * @returns the disclosed window or input cap size, or 0 when no field states one.
 */
export function resolveContextTokens(model: ModelContextTarget): number {
  const disclosedContext = model.contextWindowSource !== 'default'
    ? (typeof model.contextWindow === 'number' && model.contextWindow > 0
      ? model.contextWindow
      : typeof model.context?.contextWindow === 'number' && model.context.contextWindow > 0
        ? model.context.contextWindow
        : undefined)
    : undefined
  if (disclosedContext !== undefined) return disclosedContext

  const disclosedInput = model.maxInputTokensSource !== 'default'
    ? (typeof model.maxInputTokens === 'number' && model.maxInputTokens > 0
      ? model.maxInputTokens
      : typeof model.context?.maxInputTokens === 'number' && model.context.maxInputTokens > 0
        ? model.context.maxInputTokens
        : undefined)
    : undefined
  if (disclosedInput !== undefined) return disclosedInput

  if (typeof model.contextWindow === 'number' && model.contextWindow > 0) {
    return model.contextWindow
  }
  const rawContext = model.context?.contextWindow
  if (typeof rawContext === 'number' && rawContext > 0) {
    return rawContext
  }
  if (typeof model.maxInputTokens === 'number' && model.maxInputTokens > 0) {
    return model.maxInputTokens
  }
  const rawInput = model.context?.maxInputTokens
  if (typeof rawInput === 'number' && rawInput > 0) {
    return rawInput
  }
  return 0
}

/** Modalities an advertised catalog never encodes in a native request. */
const DISCLOSURE_ONLY_MODALITIES: ReadonlySet<string> = new Set(['audio', 'video', 'pdf'])

/**
 * Disclosure-side modalities the adapter does not send in a native request.
 * Text and image stay out of this set: an absent effective list means unknown,
 * not that the adapter refuses them.
 * @param model - catalog row carrying effective and advertised modality lists.
 * @returns advertised audio/video/pdf tokens absent from the effective list.
 */
export function advertisedOnlyModalities(
  model: Pick<ModelContextTarget, 'inputModalities' | 'advertisedInputModalities'>,
): readonly string[] {
  const effective = new Set(model.inputModalities ?? [])
  return (model.advertisedInputModalities ?? [])
    .filter(modality => DISCLOSURE_ONLY_MODALITIES.has(modality) && !effective.has(modality))
}

/** Format context tokens compactly (e.g. 1M, 128K, 1.05M). */
export function formatCompactContext(tokens?: number): string {
  if (!tokens || tokens <= 0) return ''
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000
    return val % 1 === 0 ? `${val}M` : `${val.toFixed(2).replace(/\.?0+$/, '')}M`
  }
  if (tokens >= 1000) {
    // Never round a disclosed capacity upward: 65,536 is 65K, not 66K.
    const val = Math.floor(tokens / 1000)
    return `${val}K`
  }
  return `${tokens}`
}
