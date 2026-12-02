import React from 'react'
import type { ChannelUi } from '../../adapter/ports/channel-ui.js'
import type { LlmModelInfo, LlmProviderInfo } from '../../adapter/ports/channel-view.js'
import {
  collapseModelRows,
  deriveModelGroups,
  filterModelCatalog,
  modelPickerLanding,
  recentCatalogModels,
  MODEL_GROUPS_LABEL_PLACEHOLDER,
  MODEL_GROUPS_PROVIDER,
  RECENTS_GROUP_PROVIDER,
  type ModelRef,
} from '../../modelGroups.js'
import { readPickerPreferences } from '../../adapter/enpoi-fleet.js'
import type { Key } from '../../ui.js'
import { wrapIndex } from '../chatOverlay.js'

type EffortCatalog = Awaited<ReturnType<ChannelUi['listEfforts']>>
type Cursor = { provider: string; index: number }
const modelKey = (model: LlmModelInfo): string => `${model.provider}/${model.id}`

/** Synthetic final row: opens the Host Providers page's Add dialog. */
export const ADD_PROVIDER_ID = '\u0000add-provider'
export const ADD_PROVIDER_PROVIDER = '\u0000providers'
const isAddProvider = (model: LlmModelInfo | undefined): boolean => model?.id === ADD_PROVIDER_ID

/**
 * Which picker region owns the terminal caret. The picker declares the
 * native cursor at whichever region the user touched last, so terminals
 * with cursor animation or trails glide between providers, models and
 * effort levels (see `ModelPicker`). `model` is the resting zone.
 */
export type ModelCursorZone = 'provider' | 'model' | 'effort'

/**
 * Provider/model navigation, group-first tabs, type-to-filter search and the
 * Web's favorite/hidden preferences for the picker.
 *
 * Model groups (chains) are a first-class tab before the provider tabs; the
 * provider tabs remain the collapsed-by-default provider list, and typing a
 * query searches every provider and group regardless of the active tab.
 * Favorites come from `enpoi-orchestration.uiPreferences.favorites`, hidden
 * models from `uiPreferences.hiddenModels` — the same keys the Web writes.
 */
export function useModelPicker({ channel, models, providers, recents, open, onPick, onCancel, addProvider }: {
  channel: ChannelUi
  models: readonly LlmModelInfo[]
  providers: readonly LlmProviderInfo[]
  /** Omitted for a backend-owned flat catalog without provider tabs. */
  recents?: readonly ModelRef[]
  open: boolean
  onPick(model: LlmModelInfo, effort: string | undefined): void
  onCancel(): void
  /** Enpoi only: append the final ``+ Add provider…`` row. */
  addProvider?: { readonly label: string; onSelect(): void }
}) {
  const providerTabs = recents !== undefined
  const [preferences, setPreferences] = React.useState<{
    favorites: readonly { provider: string; model: string }[]
    hidden: Readonly<Record<string, readonly string[]>>
  }>({ favorites: [], hidden: {} })
  const [query, setQuery] = React.useState('')
  // Web parity: hidden models are filtered by default. Alt+H reveals them for
  // this picker session (the stored preference is untouched).
  const [showHidden, setShowHidden] = React.useState(false)
  const queryRef = React.useRef(query)
  // Load the Web's picker preferences when the picker opens; a settings write
  // from the Web (favorite/hide) is visible on the next open with no restart.
  React.useEffect(() => {
    if (!open) return undefined
    let live = true
    void readPickerPreferences().then(next => {
      if (live) setPreferences({ favorites: next.favorites, hidden: next.hidden })
    }).catch(() => undefined)
    return () => { live = false }
  }, [open])
  const favoriteKeys = React.useMemo(() => new Set(preferences.favorites.map(entry => `${entry.provider}/${entry.model}`)), [preferences.favorites])
  // Manual pins (`uiPreferences.hiddenModels`, still useful as a fallback on a
  // Host that publishes no resolved map) UNION the Host's resolved rule/gate
  // decisions the source list already carries (`catalogRules.resolved`). The
  // picker never re-derives visibility from model names or allowlists.
  const hiddenKeys = React.useMemo(() => new Set([
    ...Object.entries(preferences.hidden).flatMap(([provider, list]) => list.map(model => `${provider}/${model}`)),
    ...models.filter(model => model.hidden === true).map(model => `${model.provider}/${model.id}`),
  ]), [preferences.hidden, models])
  /** Favorites keep a ★ prefix; hidden models leave the picker unless pinned
   *  or the user reveals them (Alt+H) for this open. */
  const decorated = React.useMemo<readonly LlmModelInfo[]>(() => models.flatMap(model => {
    const key = `${model.provider}/${model.id}`
    const favorite = favoriteKeys.has(key)
    const hidden = hiddenKeys.has(key)
    if (hidden && !favorite && !showHidden) return []
    const name = favorite ? (model.name.startsWith('★ ') ? model.name : `★ ${model.name}`) : model.name
    return [hidden ? { ...model, name: `${name} (hidden)` } : { ...model, name }]
  }), [models, favoriteKeys, hiddenKeys, showHidden])

  const providerGroups = React.useMemo(
    () => providerTabs ? deriveModelGroups(decorated, providers, recents) : [],
    [decorated, providers, recents, providerTabs],
  )
  const chainGroups = React.useMemo(
    () => new Set(decorated.flatMap(model => model.group === undefined ? [] : [model.group])),
    [decorated],
  )
  const groups = React.useMemo(() => {
    if (!providerTabs || chainGroups.size === 0) return providerGroups
    return [
      { provider: MODEL_GROUPS_PROVIDER, label: MODEL_GROUPS_LABEL_PLACEHOLDER, count: chainGroups.size },
      ...providerGroups,
    ]
  }, [providerGroups, chainGroups, providerTabs])
  const groupsRef = React.useRef(groups)
  groupsRef.current = groups

  const [cursor, setCursor] = React.useState<Cursor>({ provider: providerTabs ? MODEL_GROUPS_PROVIDER : channel.provider, index: providerTabs ? 0 : -1 })
  const cursorRef = React.useRef(cursor)
  const activeRef = React.useRef(open)
  const tabFocus = React.useRef(new Map<string, number>())
  const [drafts, setDrafts] = React.useState(new Map<string, string>())
  const draftsRef = React.useRef(drafts)
  const [catalogs, setCatalogs] = React.useState(new Map<string, EffortCatalog | 'error'>())
  const [cursorZone, setCursorZone] = React.useState<ModelCursorZone>('model')
  const [expandedGroups, setExpandedGroups] = React.useState<ReadonlySet<string>>(() => new Set())
  const expandedRef = React.useRef(expandedGroups)
  expandedRef.current = expandedGroups
  /** The picker opened before its catalog arrived (a cold start). When the
   *  real rows land, re-land on the model-group/current route exactly as a
   *  warm open would, unless the user already navigated the empty list. */
  const openedEmptyRef = React.useRef(false)
  /** Any deliberate navigation since this open; suppresses the re-land. */
  const navigatedRef = React.useRef(false)

  /**
   * The visible model rows for a tab. A query searches every provider and
   * group (and bypasses collapse, so a match inside a closed group is still
   * reachable). Otherwise chain groups stay collapsed to their head row until
   * the user expands them; a member pick is then a separate action.
   */
  const addRow: LlmModelInfo | undefined = addProvider === undefined
    ? undefined
    : { provider: ADD_PROVIDER_PROVIDER, id: ADD_PROVIDER_ID, name: addProvider.label }
  const withAddRow = (list: readonly LlmModelInfo[]): readonly LlmModelInfo[] =>
    addRow === undefined ? list : [...list, addRow]
  const modelsFor = (provider: string): readonly LlmModelInfo[] => {
    if (query.trim() !== '') return withAddRow(filterModelCatalog(decorated, query))
    if (!providerTabs) return collapseModelRows(decorated, expandedRef.current)
    if (provider === MODEL_GROUPS_PROVIDER) {
      return withAddRow(collapseModelRows(decorated.filter(model => model.group !== undefined || model.chainHead === true), expandedRef.current))
    }
    return withAddRow(provider === RECENTS_GROUP_PROVIDER
      ? recentCatalogModels(recents ?? [], decorated)
      : decorated.filter(model => model.provider === provider))
  }
  const normalize = (value: Cursor): Cursor => {
    const currentGroups = groupsRef.current
    const fallback = currentGroups[0]?.provider ?? RECENTS_GROUP_PROVIDER
    const provider = !providerTabs ? channel.provider : currentGroups.some(group => group.provider === value.provider) ? value.provider : fallback
    const list = modelsFor(provider)
    // A flat catalog's initial focus follows the live model when its async
    // list arrives. Explicit navigation replaces the -1 sentinel.
    const index = !providerTabs && value.index < 0
      ? list.findIndex(model => model.provider === channel.provider && model.id === channel.model)
      : value.index
    return { provider, index: Math.max(0, Math.min(index, list.length - 1)) }
  }
  const selected = normalize(cursor)
  const provider = selected.provider
  const listed = React.useMemo(
    () => modelsFor(provider),
    [provider, decorated, recents, query, providerTabs, expandedGroups, addRow],
  )
  const focused = listed[selected.index]
  const focusedKey = focused === undefined ? undefined : modelKey(focused)
  const catalog = focusedKey === undefined ? undefined : catalogs.get(focusedKey)

  // The ref advances synchronously so Tab/arrow/Enter in one stdin batch
  // operate on the newly focused row, before React commits another frame.
  React.useLayoutEffect(() => {
    cursorRef.current = selected
    activeRef.current = open
  })
  const focus = (next: Cursor): void => {
    navigatedRef.current = true
    const value = normalize(next)
    cursorRef.current = value
    tabFocus.current.set(value.provider, value.index)
    setCursor(value)
  }
  const setQueryValue = (next: string): void => {
    navigatedRef.current = true
    queryRef.current = next
    setQuery(next)
    const value = normalize({ ...normalize(cursorRef.current), index: 0 })
    cursorRef.current = value
    setCursor(value)
  }
  const reset = (): void => {
    const landing = modelPickerLanding(decorated, channel.provider, channel.model, recents)
    activeRef.current = true
    tabFocus.current.clear()
    navigatedRef.current = false
    openedEmptyRef.current = decorated.length === 0
    const initial = providerTabs
      ? chainGroups.size > 0
        ? { provider: MODEL_GROUPS_PROVIDER, index: 0 }
        : { provider: landing.group ?? RECENTS_GROUP_PROVIDER, index: landing.index }
      : { provider: channel.provider, index: -1 }
    queryRef.current = ''
    setQuery('')
    // A bare member of a chain is hidden while its group is collapsed; open
    // that one group so the live route is visible (and highlighted) instead
    // of parking focus on the group head as if the chain were selected.
    const liveMember = decorated.find(model => model.chainHead !== true && model.group !== undefined
      && model.provider === channel.provider && model.id === channel.model)
    expandedRef.current = liveMember?.group === undefined ? new Set() : new Set([liveMember.group])
    setExpandedGroups(expandedRef.current)
    cursorRef.current = initial
    setCursor(initial)
    // Opening is model navigation: the caret starts on the focused model row.
    setCursorZone('model')
    draftsRef.current = new Map()
    setDrafts(draftsRef.current)
    setCatalogs(new Map())
  }
  // Cold-start live recovery: the picker is opened at t≈0 before `models` has
  // arrived, so `reset()` can only see an empty catalogue (its landing is the
  // empty recents tab). When the real rows land during the same open, land on
  // the same route a warm open would (model-group tab when chains exist,
  // otherwise the landing tab) without the user closing/reopening. Deliberate
  // navigation (arrow/Tab/typing) is respected and never yanked.
  React.useEffect(() => {
    if (!open) { openedEmptyRef.current = false; return }
    if (decorated.length === 0) { openedEmptyRef.current = true; return }
    if (!openedEmptyRef.current) return
    openedEmptyRef.current = false
    if (navigatedRef.current) return
    const landing = modelPickerLanding(decorated, channel.provider, channel.model, recents)
    const initial: Cursor = providerTabs
      ? chainGroups.size > 0
        ? { provider: MODEL_GROUPS_PROVIDER, index: 0 }
        : { provider: landing.group ?? RECENTS_GROUP_PROVIDER, index: landing.index }
      : { provider: channel.provider, index: Math.max(0, decorated.findIndex(model => model.provider === channel.provider && model.id === channel.model)) }
    const liveMember = decorated.find(model => model.chainHead !== true && model.group !== undefined
      && model.provider === channel.provider && model.id === channel.model)
    expandedRef.current = liveMember?.group === undefined ? new Set() : new Set([liveMember.group])
    setExpandedGroups(expandedRef.current)
    cursorRef.current = initial
    setCursor(initial)
    setCursorZone('model')
  }, [open, decorated, chainGroups, providerTabs, recents, channel.provider, channel.model])
  React.useEffect(() => {
    if (!open || focused === undefined || isAddProvider(focused) || catalog !== undefined) return
    let current = true
    const key = modelKey(focused)
    void Promise.resolve().then(() => channel.listEfforts({ provider: focused.provider, model: focused.id })).then(result => {
      if (current) setCatalogs(previous => new Map(previous).set(key, result))
    }).catch(() => {
      if (current) setCatalogs(previous => new Map(previous).set(key, 'error'))
    })
    return () => { current = false }
  }, [open, channel, focusedKey, catalog])

  const effortFor = (model: LlmModelInfo, result: EffortCatalog | 'error' | undefined): string | undefined => {
    if (result === undefined || result === 'error') return undefined
    const draft = draftsRef.current.get(modelKey(model))
    const value = draft ?? (model.provider === channel.provider && model.id === channel.model
      ? channel.reasoningEffort ?? result.defaultEffort : result.defaultEffort)
    return result.efforts.some(effort => effort.id === value) ? value : undefined
  }
  // Every action names the region it drives, so the caret declaration (and the
  // terminal animation it feeds) follows the last-touched region instead of
  // snapping back to the model list. The zone is set in the same commit as the
  // focus change — a provider switch swaps the whole list, and the caret must
  // land on the new provider strip, not on a row that just appeared.
  const focusProvider = (provider: string): void => {
    if (!groups.some(group => group.provider === provider)) return
    const current = normalize(cursorRef.current)
    tabFocus.current.set(current.provider, current.index)
    const list = modelsFor(provider)
    const initial = provider === RECENTS_GROUP_PROVIDER || provider === MODEL_GROUPS_PROVIDER
      ? 0
      : Math.max(0, list.findIndex(model => model.provider === channel.provider && model.id === channel.model))
    focus({ provider, index: tabFocus.current.get(provider) ?? initial })
    setCursorZone('provider')
  }
  const moveModel = (delta: 1 | -1): void => {
    const current = normalize(cursorRef.current)
    const count = modelsFor(current.provider).length
    if (count === 0) return
    focus({ ...current, index: wrapIndex(current.index, delta, count) })
    setCursorZone('model')
  }
  /** Expand/collapse the chain head under the cursor (→ or Space). */
  const toggleGroup = (model: LlmModelInfo | undefined): boolean => {
    if (model?.chainHead !== true || model.group === undefined) return false
    const next = new Set(expandedRef.current)
    if (next.has(model.group)) next.delete(model.group)
    else next.add(model.group)
    expandedRef.current = next
    setExpandedGroups(next)
    return true
  }
  const pickEffort = (index: number): void => {
    const current = normalize(cursorRef.current)
    const model = modelsFor(current.provider)[current.index]
    if (model === undefined) return
    const result = catalogs.get(modelKey(model))
    if (result === undefined || result === 'error') return
    const option = result.efforts[index]
    if (option === undefined) return
    draftsRef.current = new Map(draftsRef.current).set(modelKey(model), option.id)
    setDrafts(draftsRef.current)
    setCursorZone('effort')
  }
  const focusModel = (index: number): void => {
    focus({ ...normalize(cursorRef.current), index })
    setCursorZone('model')
  }
  const confirm = (): void => {
    if (!activeRef.current) return
    const current = normalize(cursorRef.current)
    const model = modelsFor(current.provider)[current.index]
    if (model === undefined) return
    activeRef.current = false
    if (isAddProvider(model)) {
      addProvider?.onSelect()
      return
    }
    // Derived defaults are preview text; only an explicit draft is a choice.
    onPick(model, draftsRef.current.get(modelKey(model)))
  }
  const cancel = (): void => {
    activeRef.current = false
    onCancel()
  }
  const handleKey = (input: string, key: Key, plainReturn: boolean): void => {
    if (!activeRef.current) return
    const current = normalize(cursorRef.current)
    const focusedModel = modelsFor(current.provider)[current.index]
    if (key.tab) {
      if (!providerTabs || groups.length === 0) return
      const index = groups.findIndex(group => group.provider === current.provider)
      focusProvider(groups[wrapIndex(index, key.shift ? -1 : 1, groups.length)]!.provider)
    } else if (key.upArrow || key.downArrow) {
      moveModel(key.upArrow ? -1 : 1)
    } else if (key.rightArrow || key.leftArrow) {
      // ←/→ are the effort control ONLY (the Web's effort pill). Group
      // open/collapse lives on Space / Enter so the two actions never fight
      // for one arrow key.
      const result = focusedModel === undefined ? undefined : catalogs.get(modelKey(focusedModel))
      if (focusedModel === undefined || result === undefined || result === 'error' || result.efforts.length === 0) return
      const index = result.efforts.findIndex(effort => effort.id === effortFor(focusedModel, result))
      pickEffort(result.efforts.length === 2
        ? (index === 0 ? 1 : 0)
        : key.rightArrow
          ? Math.max(0, Math.min(result.efforts.length - 1, index + 1))
          : Math.max(0, Math.min(result.efforts.length - 1, index - 1)))
    } else if (plainReturn) {
      confirm()
    } else if (key.backspace || key.delete) {
      if (queryRef.current !== '') setQueryValue(queryRef.current.slice(0, -1))
    } else if (key.meta && input === 'h') {
      // Alt+H reveals/hides the Web's hidden-model set without rewriting it.
      setShowHidden(previous => !previous)
    } else if (key.escape || (key.ctrl && input === 'c')) {
      if (queryRef.current !== '') setQueryValue('')
      else cancel()
    } else if (input === ' ') {
      // Space toggles a chain head; everywhere else it is part of the query.
      if (toggleGroup(focusedModel)) return
      setQueryValue(queryRef.current + ' ')
    } else if (!key.ctrl && !key.meta && input !== '' && !key.return) {
      const typed = input.replace(/\p{Cc}/gu, '')
      if (typed !== '') setQueryValue(queryRef.current + typed)
    }
  }
  return {
    groups, provider: selected.provider, models: listed, index: selected.index,
    efforts: catalog === undefined || catalog === 'error' ? [] : catalog.efforts,
    effortId: focused === undefined || isAddProvider(focused) ? undefined : effortFor(focused, catalog),
    effortsLoading: focused !== undefined && !isAddProvider(focused) && catalog === undefined,
    effortError: catalog === 'error',
    levelsFallback: catalog !== undefined && catalog !== 'error' && catalog.levelsFallback === true,
    cursorZone,
    query,
    searching: query !== '',
    groupCount: chainGroups.size,
    expandedGroups,
    showHidden,
    hiddenCount: hiddenKeys.size,
    reset, focusProvider, focusModel,
    moveModel, pickEffort, confirm, cancel, handleKey,
  }
}
