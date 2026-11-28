/** Composer model/effort/detail menu and the standalone Fleet Routing picker. */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular,
  IconCloseFillRegular, IconDataOutlineRegular, Input, isMobileDevice, MenuSurface, observeStickyMenuGroups,
  Sheet, StateDot, Tag, Toast, supportsCssAnchorPositioning, useSheetPresentation } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { ModelDirectoryState } from './directory.ts'
import type { ModelLabelOwner, ModelMenuControls, ModelMenuPaneRef, ModelSelectInjected } from './slots.ts'
import { orderModelProviders } from './provider-order.ts'
import { IconStar, IconGrip, IconChain, IconBrain } from './icons.tsx'
import { MODEL_GROUPS_CHANGED_EVENT, ensureModelGroups, modelGroupById, pickerModelGroups, refreshModelGroups } from './model-groups.ts'
import { CATALOG_VISIBILITY_CHANGED_EVENT, catalogVisibilitySnapshot, ensureCatalogVisibility } from './catalog-visibility.ts'
import { editPickerPreferences, getPickerPreferences, PICKER_PREFERENCES_CHANGED,
  getRecentModels, recordRecentModel, toggleGroupCollapsed, formatCompactContext, resolveContextTokens,
  type ModelContextTarget } from './model-picker-store.ts'
import { sameModelRef, type ModelRef } from './model-picker-preferences.ts'
import { resolveSectionCollapsed, toggleSearchCollapse, type SearchCollapseToggles } from './picker-collapse.ts'
import { ambiguousModelKeys, modelRowKey } from './picker-duplicates.ts'
import { movePickerFocus, pickerNavTargets, nextTypeAheadTarget, typeAheadQuery, type PickerNavMove } from './picker-navigation.ts'
import css from './ModelSelect.module.css'

export interface ModelSelectOverride {
  current: ModelSelection | null
  select: (selection: ModelSelection) => Promise<boolean>
  placeholder?: string
}

type Translate = PropsLocale<'model'>['t']
type Pane = 'root' | 'model' | 'effort' | ModelMenuPaneRef
type RenderSlots = PropsRenderSlots<'conversation.input.model.label' | 'conversation.input.model.options' | 'conversation.input.model.pane'>
type Model = ModelDirectoryState['groups'][number]['models'][number]
type Row = {
  key: string
  name: string
  provider: string
  model?: Model
  route?: ModelSelection
  selected: boolean
  tagged?: boolean
  hidden?: boolean
  note?: string | undefined
  tags?: ReactNode
  favorite?: ModelRef
  chain?: boolean
}
type Section = { key: string; label: string; rows: Row[]; provider?: string }

function readList(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') } catch { return null }
}

function visibilityPins(key: string): ReadonlyMap<string, ReadonlySet<string>> {
  const value = readList(key)
  return typeof value === 'object' && value !== null
    ? new Map(Object.entries(value).flatMap(([provider, ids]) => Array.isArray(ids) ? [[provider, new Set<string>(ids)]] : []))
    : new Map()
}

function sameRoute(a: ModelSelection | null, b: ModelSelection): boolean {
  return a !== null && a.provider === b.provider && a.model === b.model && a.chain === b.chain
}

function CapabilityTags({ model, t }: { model: ModelContextTarget; t: Translate }) {
  const tokens = resolveContextTokens(model)
  const disclosed = (model.contextWindowSource !== 'default' && (model.contextWindow ?? model.context?.contextWindow ?? 0) > 0)
    || (model.maxInputTokensSource !== 'default' && (model.maxInputTokens ?? model.context?.maxInputTokens ?? 0) > 0)
  const assumed = !disclosed && (model.contextWindowSource === 'default' || model.maxInputTokensSource === 'default')
  const size = formatCompactContext(tokens)
  return <>
    {size !== '' && <span className={css.contextTag}>{assumed ? t('context.assumed', { tokens: size }) : size}</span>}
    {model.unverified === true && <span className={css.ruleTag}>{t('capability.unverified')}</span>}
  </>
}

export function ModelSelect({ locked, available, sessionless, directory, load, select, resolveText, renderSlot: scopedRenderSlot, compact, override, t }:
  Omit<ModelSelectInjected, 'select' | 'resolveText'> & PropsLocale<'model'> & {
    locked: boolean
    select: (selection: ModelSelection) => Promise<RemoteResult<void> | boolean | undefined>
    resolveText?: ModelSelectInjected['resolveText']
    renderSlot?: RenderSlots['renderSlot']
    compact?: boolean
    override?: ModelSelectOverride
  }) {
  // A session-scoped child slot throws without a scope binding: the session-less seat draws built-ins.
  const renderSlot = sessionless === true ? undefined : scopedRenderSlot
  const state = useSyncExternalStore(directory.subscribe, directory.getSnapshot)
  const active = override === undefined ? state.current : override.current
  const standalone = scopedRenderSlot === undefined
  const sheet = useSheetPresentation()
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<Pane>('root')
  const [direct, setDirect] = useState(false)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState<string | null>(null)
  const [searchToggles, setSearchToggles] = useState<SearchCollapseToggles>(() => new Map())
  const [prefsVersion, refresh] = useState(0)
  const [drag, setDrag] = useState<{ provider: string } | { favorite: ModelRef } | null>(null)
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null)
  const [selectionFocus, setSelectionFocus] = useState(false)
  const toastSeq = useRef(0)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const effortTrigger = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLButtonElement | null>(null)
  const menu = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const focusReturn = useRef<Pane | null>(null)
  const typeAhead = useRef({ buffer: '', at: 0 })
  const lastAction = useRef<'load' | 'select'>('load')
  const id = useId()
  const anchorStyle: CSSProperties & Record<'--dsh-model-anchor', string> = {
    '--dsh-model-anchor': `--dsh-model-${id.replaceAll(':', '')}`,
  }
  const pending = override === undefined ? state.pending : null
  const busy = pending !== null
  // CSS anchor positioning places the portalled picker where the engine has it.
  // Older Firefox/WebKit drop `anchor()`, so the fork's measured placement
  // (right-aligned above the trigger) takes over there.
  const jsPlacement = open && !sheet && !supportsCssAnchorPositioning()
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    const repaint = () => { refresh(value => value + 1) }
    const groupsChanged = () => { repaint(); void refreshModelGroups() }
    const events = [PICKER_PREFERENCES_CHANGED, 'dsh:hidden-models-changed', 'storage', CATALOG_VISIBILITY_CHANGED_EVENT]
    for (const event of events) window.addEventListener(event, repaint)
    window.addEventListener(MODEL_GROUPS_CHANGED_EVENT, groupsChanged)
    let disposed = false
    void Promise.all([ensureModelGroups(), ensureCatalogVisibility()]).then(() => { if (!disposed) repaint() })
    return () => {
      disposed = true
      for (const event of events) window.removeEventListener(event, repaint)
      window.removeEventListener(MODEL_GROUPS_CHANGED_EVENT, groupsChanged)
    }
  }, [])
  useEffect(() => { if (available) load() }, [available, load])

  const accountName = t('provider.account')
  const groups = useMemo(() => orderModelProviders(state.groups), [state.groups])
  const groupsById = useMemo(() => new Map(groups.map(group => [group.id, group])), [groups])
  const providerName = (provider: string): string => provider === 'deepseek-account' ? accountName : groupsById.get(provider)?.name ?? provider
  const currentModel = active === null ? undefined : groupsById.get(active.provider)?.models.find(model => model.id === active.model)
  const ambiguous = useMemo(() => ambiguousModelKeys(groups), [groups])
  const chains = useMemo(() => pickerModelGroups(), [prefsVersion])
  const searchIndex = useMemo(() => groups.map(group => ({ group, index: new TextSearchIndex(group.models, model => ({
    fuzzy: [model.name, model.id], substring: [model.description],
  })) })), [groups])
  const preferences = useMemo(() => open ? getPickerPreferences() : null, [open, prefsVersion])
  const recents = useMemo(() => open ? getRecentModels() : [], [open, prefsVersion])
  const pins = useMemo(() => ({ hidden: visibilityPins('dsh_hidden_models_v1'), shown: visibilityPins('dsh_shown_models_v1'),
    decisions: catalogVisibilitySnapshot() }), [prefsVersion])
  const collapsed = useMemo(() => {
    const saved = readList('dsh_collapsed_groups_v2')
    return new Set<string>(Array.isArray(saved) ? saved : [])
  }, [prefsVersion])
  const showSearch = standalone || chains.length > 0 || groups.reduce((n, group) => n + group.models.length, 0) > 4
  const q = showSearch ? query.trim() : ''
  const searching = q !== ''
  const ordered = useMemo(() => {
    if (preferences === null) return groups
    const rank = new Map(preferences.providerOrder.map((key, index) => [key, index]))
    return groups.toSorted((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
  }, [groups, preferences])

  const sections = useMemo<Section[]>(() => {
    if (!open || pane !== 'model') return []
    const result: Section[] = []
    const matched = new Map(searchIndex.map(({ group, index }) => [group.id, index.search(q)]))
    const concrete = (provider: string, model: Model, reveal: boolean): Row | undefined => {
      const route = { provider, model: model.id }
      const selected = sameRoute(active, route)
      const isHead = active?.provider === provider && active.model === model.id
      const decision = pins.decisions.get(`${provider}/${model.id}`)
      const manuallyHidden = pins.hidden.get(provider)?.has(model.id) === true
      const hidden = !isHead && (manuallyHidden || (!pins.shown.get(provider)?.has(model.id) && decision?.state === 'hidden'))
      if (hidden && (!reveal || manuallyHidden || decision?.source === 'manual')) return undefined
      const note = hidden || (decision?.state === 'visible' && decision.source === 'manual' && decision.reason !== 'pinned visible')
        ? decision?.reason ?? undefined : undefined
      return { key: modelRowKey(provider, model.id), name: model.name, provider, model, selected,
        tagged: ambiguous.has(modelRowKey(provider, model.id)), hidden, note,
        ...hidden ? {} : { route, favorite: { provider, modelId: model.id } } }
    }
    const add = (key: string, label: string, rows: Row[], provider?: string): void => {
      if (rows.length > 0) result.push({ key, label, rows, ...provider === undefined ? {} : { provider } })
    }
    add('__chains__', t('group.groups'), chains.flatMap((chain): Row[] => {
      const match = [chain.label, chain.id, ...chain.members.map(member => `${member.provider}/${member.model}`)]
        .some(text => text.toLowerCase().includes(q.toLowerCase()))
      if (!match) return []
      const head = chain.members[0]
      const route: ModelSelection | undefined = chain.disabled || head === undefined ? undefined : {
        provider: head.provider, model: head.model, chain: chain.id,
        ...head.effort === undefined ? {} : { reasoningEffort: head.effort },
      }
      return [{ key: chain.id, name: chain.label, provider: t('group.groups'), selected: active?.chain === chain.id,
        chain: true, note: chain.warnings.join('\n') || chain.members.map(member => `${member.provider}/${member.model}`).join('\n'),
        ...route === undefined ? {} : { route }, tags: <>
          <span className={css.contextTag}>{chain.disabled ? t('group.disabled') : head === undefined ? t('group.noMembers')
            : t(chain.members.length === 1 ? 'group.model' : 'group.models', { count: chain.members.length })}</span>
          {!chain.disabled && chain.selectors.length > 0 && <span className={css.dynamicTag}>{t('group.dynamic')}</span>}
        </> }]
    }))
    const fromRefs = (refs: readonly ModelRef[]): Row[] => refs.flatMap(ref => {
      const model = matched.get(ref.provider)?.find(item => item.id === ref.modelId)
      const row = model === undefined ? undefined : concrete(ref.provider, model, false)
      return row === undefined ? [] : [row]
    })
    const favorites = preferences?.favorites ?? []
    add('__favorites__', t('group.favorites'), fromRefs(favorites))
    if (!searching) add('__recents__', t('group.recent'), fromRefs(recents.filter(ref => !favorites.some(fav => sameModelRef(fav, ref)))))
    for (const group of ordered) {
      const rows = (matched.get(group.id) ?? []).flatMap(model => {
        const row = concrete(group.id, model, searching)
        return row === undefined ? [] : [row]
      })
      add(group.id, group.id === 'deepseek-account' ? accountName : group.name, rows, group.id)
    }
    return result
  }, [open, pane, searchIndex, q, pins, active, ambiguous, chains, t, preferences, searching, recents, ordered, accountName])

  const expanded = (key: string): boolean => !resolveSectionCollapsed(key, searching, collapsed, searchToggles)
  const rowId = (section: Section, row: Row): string => `${id}-row-${encodeURIComponent(JSON.stringify([section.key, row.key]))}`
  const navigable = sections.flatMap(section => expanded(section.key) ? section.rows.flatMap(row => row.route === undefined
    ? [] : [{ id: rowId(section, row), row }]) : [])
  const activeRow = navigable.find(row => row.id === highlight) ?? navigable.find(({ row }) => row.selected) ?? navigable[0]

  const chainLabel = active?.chain === undefined ? undefined : modelGroupById(active.chain)?.label ?? active.chain
  const waiting = active === null && state.status === 'loading' && override === undefined
  const activeProvider = active === null ? undefined : providerName(active.provider)
  const modelName = chainLabel ?? currentModel?.name ?? (active === null
    ? override?.placeholder ?? t(waiting ? 'trigger.loading' : 'trigger.fallback')
    : `${activeProvider}/${active.model}`)
  const providerTag = chainLabel === undefined && active !== null && ambiguous.has(modelRowKey(active.provider, active.model)) ? activeProvider : undefined
  const reasoning = currentModel?.reasoning
  const savedEffort = active?.reasoningEffort
  const staleEffort = currentModel !== undefined && savedEffort !== undefined && !reasoning?.efforts.some(level => level.id === savedEffort)
  const effectiveEffort = savedEffort ?? reasoning?.defaultEffort
  const effortChoices = currentModel === undefined ? [] : [
    ...(staleEffort || (reasoning !== undefined && reasoning.defaultEffort === undefined)
      ? [{ id: undefined, name: t('effort.providerDefault') }] : []),
    ...(reasoning?.efforts ?? []),
  ]
  const effortName = currentModel === undefined || effortChoices.length === 0 ? undefined
    : reasoning?.efforts.find(level => level.id === effectiveEffort)?.name ?? effectiveEffort ?? t('effort.providerDefault')

  const reload = (): void => { lastAction.current = 'load'; load() }
  const resetQuery = (): void => { setQuery(''); setHighlight(null); setSearchToggles(new Map()) }
  const close = (focus = false): void => {
    setOpen(false)
    if (focus) queueMicrotask(() => { opener.current?.focus() })
  }
  const show = (next: Pane, skipRoot = false): void => {
    resetQuery(); setSelectionFocus(false); setDirect(skipRoot); focusReturn.current = null
    setPane(next); setOpen(true); reload()
  }
  const drill = (next: Pane): void => { resetQuery(); setPane(next) }
  const back = (): void => { focusReturn.current = pane; setPane('root') }
  const reportFailure = (text: string): void => { setToast({ id: ++toastSeq.current, text }) }
  const controls: ModelMenuControls = {
    locked: locked || busy,
    dismiss: () => { close(); opener.current?.focus() },
    reportFailure,
  }
  const submit = (next: ModelSelection): void => {
    if (controls.locked) return
    const same = sameRoute(active, next) && (pane !== 'effort' ? !staleEffort : effectiveEffort === next.reasoningEffort)
    if (same) { setSelectionFocus(true); close(true); return }
    if (pane === 'model' && next.chain === undefined) recordRecentModel(next.provider, next.model)
    lastAction.current = 'select'
    setSelectionFocus(true)
    if (standalone) close(true)
    else opener.current?.focus()
    void (override?.select ?? select)(next).then(result => {
      if (result === true || (result !== undefined && result !== false && result.ok)) {
        if (!standalone) close(true)
      } else if (result !== undefined && result !== false) {
        reportFailure(result.error.code === 'session/writer-held' ? t('error.sessionInUse')
          : t('error.action', { message: `${result.error.code}: ${result.error.message}` }))
      } else if (result === false && directory.getSnapshot().error !== null) {
        reportFailure(t('error.action', { message: directory.getSnapshot().error }))
      }
    }).catch((error: unknown) => { reportFailure(t('error.action', { message: String(error) })) })
  }

  useEffect(() => {
    if (!open || sheet) return
    const outside = (event: Event): void => {
      if (event.target instanceof Node && !root.current?.contains(event.target) && !menu.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('mousedown', outside)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('mousedown', outside) }
  }, [open, sheet])
  useLayoutEffect(() => {
    if (!jsPlacement) { setMenuPos(null); return }
    const place = (): void => {
      const rect = opener.current?.getBoundingClientRect()
      const panel = menu.current
      if (rect === undefined || panel === null) return
      const margin = 12
      const vw = window.innerWidth
      const vh = window.innerHeight
      const lw = panel.offsetWidth
      const lh = panel.offsetHeight
      let x = rect.right - lw
      let y = rect.top - 8 - lh
      if (lw > 0) x = Math.min(Math.max(x, margin), Math.max(margin, vw - lw - margin))
      if (lh > 0) y = Math.min(Math.max(y, margin), Math.max(margin, vh - lh - margin))
      setMenuPos(current => current !== null && current.left === x && current.top === y ? current : { left: x, top: y })
    }
    place()
    // The hidden pre-render is measured in the same commit, so the first paint
    // is already placed; a short burst catches the opening settle.
    let frame: number | undefined
    let remaining = 4
    const settle = (): void => {
      frame = undefined
      place()
      remaining -= 1
      if (remaining > 0) frame = requestAnimationFrame(settle)
    }
    frame = requestAnimationFrame(settle)
    const observer = typeof ResizeObserver === 'function' && menu.current !== null
      ? new ResizeObserver(() => { place() })
      : undefined
    if (observer !== undefined && menu.current !== null) observer.observe(menu.current)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [jsPlacement, open, pane, showSearch])
  useLayoutEffect(() => {
    if (!showSearch) { setQuery(''); setHighlight(null); setSearchToggles(new Map()) }
  }, [showSearch])
  useEffect(() => {
    if (!open) return
    if (pane === 'root') {
      const from = focusReturn.current
      focusReturn.current = null
      if (from === null) return
      const cell = typeof from === 'object'
        ? [...(menu.current?.querySelectorAll<HTMLButtonElement>('[data-model-menu-pane]') ?? [])].find(item => item.dataset.modelMenuPane === from.key)
        : menu.current?.querySelector<HTMLButtonElement>(`[data-model-cell="${from}"]`)
      ;(cell ?? opener.current)?.focus()
    } else if (typeof pane === 'object') {
      if (!menu.current?.contains(document.activeElement)) {
        const placed = menu.current?.querySelector<HTMLElement>('[autofocus]')
        ;(placed ?? menu.current)?.focus()
      }
    } else if (pane === 'model' && showSearch && !sheet && !isMobileDevice()) {
      search.current?.focus()
    } else if (!sheet) {
      const checked = menu.current?.querySelector<HTMLElement>('[aria-checked="true"]:not([disabled]), [data-model-selected] button:not([disabled])')
      ;(checked ?? pickerNavTargets(menu.current)[0] ?? opener.current)?.focus()
    }
  }, [open, pane, showSearch, sheet])
  useEffect(() => {
    if (list.current !== null) return observeStickyMenuGroups(list.current)
  }, [sections, sheet])
  const activeId = activeRow?.id
  useLayoutEffect(() => {
    if (open && pane === 'model' && activeId !== undefined && document.activeElement === search.current) {
      document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [open, pane, activeId])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!open || event.defaultPrevented || event.nativeEvent.isComposing) return
    const key = event.key
    const detail = typeof pane === 'object'
    if (key === 'Escape' || (key === 'Tab' && (event.shiftKey || detail))) {
      event.preventDefault(); event.stopPropagation()
      if (pane !== 'root' && !direct && !(key === 'Tab' && detail)) back()
      else close(true)
      return
    }
    const input = event.target === search.current
    const editing = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]') !== null
    const move: PickerNavMove | undefined = key === 'ArrowDown' ? 'next' : key === 'ArrowUp' ? 'previous'
      : !editing && key === 'Home' ? 'first' : !editing && key === 'End' ? 'last' : undefined
    if (pane === 'model' && input && !standalone && move !== undefined) {
      event.preventDefault()
      const at = navigable.findIndex(row => row.id === activeId)
      if (!busy && navigable.length > 0) {
        const next = navigable[(at + (move === 'next' ? 1 : -1) + navigable.length) % navigable.length]
        setHighlight(next?.id ?? null)
      }
      return
    }
    if (input && (key === 'Enter' || key === 'Tab')) {
      if (key === 'Tab' && activeRow === undefined) return
      event.preventDefault(); event.stopPropagation()
      if (activeRow?.row.route !== undefined) submit(activeRow.row.route)
      return
    }
    if (detail || (editing && !input)) return
    const items = pane === 'root'
      ? [...(menu.current?.querySelectorAll<HTMLButtonElement>('button:is([role="menuitem"], [role="menuitemradio"], [role="switch"]):not([disabled])') ?? [])]
      : pickerNavTargets(menu.current)
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (move !== undefined) {
      event.preventDefault()
      if (pane !== 'root') { movePickerFocus(menu.current, move); return }
      const at = focused === null ? -1 : items.indexOf(focused)
      const next = move === 'first' ? 0 : move === 'last' ? items.length - 1
        : move === 'next' ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1
      items[next]?.focus()
    } else if (key === 'Tab' && focused !== null) {
      if (items.includes(focused)) { event.preventDefault(); event.stopPropagation(); focused.click() }
      else if (focused === opener.current) {
        const target = pane === 'model' && showSearch ? search.current
          : menu.current?.querySelector<HTMLElement>('[aria-checked="true"]:not([disabled])') ?? items[0]
        if (target !== null && target !== undefined) { event.preventDefault(); target.focus() }
      }
    } else if (!input && pane === 'model' && key.length === 1 && key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      typeAhead.current = typeAheadQuery(typeAhead.current, key, Date.now())
      const target = nextTypeAheadTarget(items, typeAhead.current.buffer, focused)
      if (target !== null) { event.preventDefault(); target.focus() }
    }
  }

  const drop = (event: DragEvent, section: Section, row?: Row): void => {
    event.preventDefault(); event.stopPropagation(); setDrag(null)
    if (searching || drag === null) return
    if ('provider' in drag && section.provider !== undefined && drag.provider !== section.provider) {
      const ids = ordered.map(group => group.id)
      editPickerPreferences({ kind: 'provider-order', move: { item: drag.provider, target: section.provider,
        side: ids.indexOf(drag.provider) < ids.indexOf(section.provider) ? 'after' : 'before' }, catalogOrder: ids })
    } else if ('favorite' in drag && row?.favorite !== undefined && section.key === '__favorites__' && !sameModelRef(drag.favorite, row.favorite)) {
      const at = (ref: ModelRef) => section.rows.findIndex(item => item.favorite !== undefined && sameModelRef(item.favorite, ref))
      editPickerPreferences({ kind: 'favorite-order', move: { item: drag.favorite, target: row.favorite,
        side: at(drag.favorite) < at(row.favorite) ? 'after' : 'before' } })
    }
  }

  if (!available) return null

  const label = (provider: string, model: Model, placement: ModelLabelOwner['placement'], selected: boolean): ReactNode => {
    const badge = model.badge
    const tag = badge === undefined ? null : <Tag className={css.badge} tone={badge.tone}>
      {resolveText === undefined ? typeof badge.text === 'string' ? badge.text : badge.text.en : resolveText(badge.text)}
    </Tag>
    const fallback = tag === null ? model.name : <span className={css.badgedName}>
      {placement === 'trigger' && <>{tag}{' '}</>}<span className={css.badgedNameText}>{model.name}</span>{placement !== 'trigger' && <>{' '}{tag}</>}
    </span>
    return <span data-provider-id={provider} data-model-id={model.id}>{renderSlot === undefined ? fallback
      : renderSlot('conversation.input.model.label', { provider: { id: provider, name: providerName(provider) }, model, placement, selected }, { fallback })}</span>
  }
  const currentLabel = chainLabel !== undefined || currentModel === undefined || active === null
    ? modelName : label(active.provider, currentModel, 'trigger', true)
  const namedCurrent = providerTag === undefined ? modelName : `${modelName}, ${providerTag}`
  const triggerAria = standalone ? namedCurrent : active === null
    ? t(waiting ? 'trigger.loading' : 'trigger.selectAria')
    : effortName === undefined ? t('trigger.aria', { model: namedCurrent })
      : t('trigger.ariaEffort', { model: namedCurrent, effort: effortName })
  const modelBody = <>
    {showSearch && <div className={css.searchHeader}>
      <Input ref={search} className={css.searchInput ?? ''} type="text" role={standalone ? undefined : 'searchbox'}
        aria-label={t(standalone ? 'search.aria' : 'search.placeholder')}
        aria-controls={`${id}-models`} aria-activedescendant={standalone || busy ? undefined : activeId}
        placeholder={t('search.placeholder')} value={query} readOnly={busy}
        onChange={event => {
          setQuery(event.target.value); setHighlight(null)
          if (event.target.value.trim() === '') setSearchToggles(new Map())
        }} />
      {query !== '' && <button type="button" className={css.clearSearchBtn} aria-label={t('search.clear')}
        onClick={() => { resetQuery(); search.current?.focus() }}><IconCloseFillRegular /></button>}
    </div>}
    {state.status === 'loading' && <div className={css.status}>{t('status.loading')}</div>}
    {state.error !== null && lastAction.current === 'load' && <div className={css.error}>
      <span>{t('error.action', { message: state.error })}</span><button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
    </div>}
    {state.failures.map(failure => <div className={css.warning} key={failure.id}>
      <span>{t('warning.groupLoad', { name: failure.id === 'deepseek-account' ? accountName : failure.name, message: failure.message })}</span>
      <button type="button" className={css.retry} onClick={reload}>{t('retry')}</button>
    </div>)}
    <div ref={list} id={`${id}-models`} className={clsx(css.pickerScrollable, 'scrollable')}
      role={standalone ? undefined : 'menu'} aria-label={t('menu.model')} hidden={sections.length === 0}>
      {sections.map((section) => {
        const body = `${id}-section-${encodeURIComponent(section.key)}`
        const shown = expanded(section.key)
        return <section key={section.key} className={css.groupSection} data-menu-group=""
          onDragOver={drag !== null && 'provider' in drag && section.provider !== undefined ? event => { event.preventDefault() } : undefined}
          onDrop={event => { drop(event, section) }}>
          <span className={css.groupStart} data-menu-group-start="" aria-hidden />
          <div className={css.groupHeader} data-menu-group-heading="">
            {!searching && section.provider !== undefined && <span className={css.dragHandle} draggable aria-hidden title={t('provider.dragReorder')}
              onDragStart={event => { event.dataTransfer.setData('text/plain', section.key); setDrag({ provider: section.key }) }}
              onDragEnd={() => { setDrag(null) }}><IconGrip /></span>}
            <button type="button" id={`${body}-heading`} className={css.groupHeaderToggle} aria-expanded={shown}
              aria-controls={shown ? body : undefined} onClick={() => {
                if (searching) setSearchToggles(previous => toggleSearchCollapse(previous, section.key))
                else toggleGroupCollapsed(section.key)
              }}>
              {section.label}<span className={css.groupBadge} aria-hidden>{section.rows.length}</span>
              <IconChevronRightOutlineRegular className={clsx(css.groupChevron, shown && css.groupChevronExpanded)} />
            </button>
          </div>
          {shown && <div role="group" aria-labelledby={`${body}-heading`} id={body} className={css.groupBody}>
            {section.rows.map((row) => {
              const route = row.route
              const key = rowId(section, row)
              const ref = row.favorite
              const starred = ref !== undefined && preferences?.favorites.some(item => sameModelRef(item, ref)) === true
              const draggable = section.key === '__favorites__' && ref !== undefined && !searching
              const provider = row.chain === true ? row.provider : providerName(row.provider)
              const accessible = `${row.name}, ${provider}`
              const title = row.note === undefined ? accessible : `${accessible}: ${row.note}`
              const contents = <>
                {row.chain === true && <IconChain className={css.chainRowIcon} aria-hidden />}
                {draggable && <span className={css.dragHandle} title={t('favorite.dragReorder')} aria-hidden><IconGrip /></span>}
                <span className={css.modelNameText}>{row.model === undefined ? row.name : label(row.provider, row.model, 'option', row.selected)}</span>
                {row.tagged === true && <span className={css.providerTag} title={provider}>{provider}</span>}
                {row.model !== undefined && <CapabilityTags model={row.model} t={t} />}
                {row.tags}
                {row.model !== undefined && row.note !== undefined && <span className={css.ruleTag}>{row.note}</span>}
                {route !== undefined && sameRoute(pending, route) ? <StateDot state="ongoing" />
                  : row.selected && <IconCheckOutlineRegular className={css.checkIcon} />}
              </>
              return <div key={key} className={clsx(css.modelRow, route === undefined && css.modelRowDisabled)} data-model-row=""
                data-model-selected={row.selected ? '' : undefined}
                data-model-hidden={row.hidden === true ? '' : undefined}
                data-model-disabled={route === undefined && row.hidden !== true ? '' : undefined}
                draggable={draggable} onDragStart={draggable ? event => {
                  event.dataTransfer.setData('text/plain', ref.modelId); setDrag({ favorite: ref })
                } : undefined} onDragEnd={() => { setDrag(null) }}
                onDragOver={draggable ? event => { event.preventDefault() } : undefined}
                onDrop={draggable ? event => { drop(event, section, row) } : undefined}>
                {route === undefined ? <div className={css.modelRowMain} aria-disabled title={title}>{contents}</div>
                  : <button id={key} type="button" role={standalone ? undefined : 'menuitemradio'} aria-checked={standalone ? undefined : row.selected}
                    aria-label={standalone || row.tagged === true || row.chain === true ? accessible : undefined} title={title}
                    className={css.modelRowMain} data-model-nav="" data-model-name={row.name.toLowerCase()}
                    data-highlighted={!standalone && key === activeId ? '' : undefined}
                    tabIndex={!standalone && showSearch ? -1 : undefined} disabled={locked || busy}
                    onFocus={() => { setHighlight(key) }} onMouseMove={() => {
                      if (standalone || busy || key === activeId) return
                      if (showSearch) setHighlight(key)
                      else document.getElementById(key)?.focus()
                    }} onClick={() => { submit(route) }}>{contents}</button>}
                {ref !== undefined && <button type="button" className={clsx(css.starBtn, starred && css.starBtnActive)}
                  aria-label={t(starred ? 'favorite.remove' : 'favorite.add')} title={t(starred ? 'favorite.remove' : 'favorite.add')}
                  aria-pressed={starred} disabled={locked || busy}
                  onClick={() => { editPickerPreferences({ kind: 'favorite', ref, starred: !starred }) }}><IconStar filled={starred} /></button>}
              </div>
            })}
          </div>}
        </section>
      })}
    </div>
    {state.status === 'ready' && sections.length === 0 && <div className={css.emptyState} role="status">
      {searching ? standalone ? t('empty.search', { query }) : t('search.empty') : t('empty.models')}
    </div>}
  </>

  const detail = typeof pane === 'object'
  const menuLabel = detail ? pane.title : t('menu.aria')
  const renderPanel = (): ReactNode => pane === 'model' ? modelBody : pane === 'effort' ? <div className={clsx(css.paneBody, 'scrollable')}>
    {effortChoices.map(level => <button key={level.id ?? 'default'} type="button" data-model-nav=""
      role={standalone ? undefined : 'menuitemradio'} aria-checked={standalone ? undefined : effectiveEffort === level.id}
      className={css.effortItem} disabled={locked || busy} onClick={() => {
        if (active === null) return
        submit({ provider: active.provider, model: active.model, ...active.chain === undefined ? {} : { chain: active.chain },
          ...level.id === undefined ? {} : { reasoningEffort: level.id } })
      }}><span className={css.modelNameText}>{level.name}</span>{pending !== null && active !== null && sameRoute(pending, active) && pending.reasoningEffort === level.id
        ? <StateDot state="ongoing" /> : effectiveEffort === level.id && <IconCheckOutlineRegular />}</button>)}
  </div> : detail ? <div className={clsx(css.paneBody, 'scrollable')}>
    {renderSlot?.('conversation.input.model.pane', controls, { entryKey: pane.key })}
  </div> : <div className={clsx(css.paneBody, 'scrollable')}>
    <button type="button" role="menuitem" data-model-cell="model" className={css.cell} onClick={() => { drill('model') }}>
      <span>{t('menu.model')}</span><span className={css.cellValue}>{currentModel === undefined || active === null || chainLabel !== undefined
        ? modelName : label(active.provider, currentModel, 'menu', true)}</span><IconChevronRightOutlineRegular />
    </button>
    {effortName !== undefined && <button type="button" role="menuitem" data-model-cell="effort" className={css.cell} onClick={() => { drill('effort') }}>
      <span>{t('menu.effort')}</span><span className={css.cellValue}>{effortName}</span><IconChevronRightOutlineRegular />
    </button>}
    {renderSlot?.('conversation.input.model.options', { ...controls, openPane: next => { drill(next) } })}
  </div>

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (sheet || (detail && event.relatedTarget === null)) return
    if (event.relatedTarget instanceof Node && (root.current?.contains(event.relatedTarget) || menu.current?.contains(event.relatedTarget))) return
    if (event.relatedTarget !== null) close()
  }
  return <div ref={root} className={clsx(css.root, compact && css.compactRoot)} onKeyDown={onKeyDown} onBlur={onBlur}
    onMouseDown={(event) => {
      const target = event.target
      if (sheet || !(target instanceof Element)) return
      if (target.closest('button') !== null || (!detail && menu.current?.contains(target)
        && target.closest('a[href], input, select, textarea, [role="button"], [contenteditable], [tabindex], [draggable="true"]') === null)) event.preventDefault()
    }}>
    <button ref={trigger} type="button" className={css.modelTrigger} data-model-trigger style={anchorStyle}
      data-selection-focus={selectionFocus ? '' : undefined} onBlur={() => { setSelectionFocus(false) }}
      aria-label={triggerAria} aria-haspopup={sheet || standalone ? 'dialog' : 'menu'} aria-expanded={open && opener.current === trigger.current}
      aria-controls={open && !sheet ? `${id}-menu` : undefined} aria-busy={busy} disabled={locked}
      title={chainLabel ?? (active === null ? modelName : `${activeProvider} · ${currentModel?.name ?? active.model}`)}
      onClick={event => {
        event.stopPropagation()
        if (open && opener.current === event.currentTarget) { close(); return }
        opener.current = event.currentTarget
        event.currentTarget.focus()
        const skipRoot = standalone || (currentModel === undefined && chainLabel === undefined)
        show(skipRoot ? 'model' : 'root', skipRoot)
      }}>
      {chainLabel !== undefined ? <IconChain className={css.chainTriggerIcon} aria-hidden /> : !standalone && <IconDataOutlineRegular size={16} />}
      {providerTag !== undefined && <span className={css.triggerProvider}>{providerTag}</span>}
      <span className={css.modelNameLabel}>{currentLabel}</span>
      {!standalone && effortName !== undefined && <span className={css.effortText}>{effortName}</span>}
      {busy ? <StateDot state="ongoing" /> : <IconChevronDownOutlineRegular className={css.chevronIcon} />}
    </button>
    {standalone && effortName !== undefined && <button ref={effortTrigger} type="button" className={css.effortTrigger} data-effort-trigger
      style={anchorStyle} aria-expanded={open && pane === 'effort'} disabled={locked}
      onClick={event => {
        event.stopPropagation()
        if (open && opener.current === event.currentTarget) { close(); return }
        opener.current = event.currentTarget; show('effort', true)
      }}><IconBrain aria-hidden /><span className={css.effortText}>{effortName}</span></button>}
    {open && (sheet ? <Sheet open onClose={() => { close(true) }} title={menuLabel} closeLabel={t('menu.close')}
      surfaceId="ui-model-selection:picker" contentClassName={css.sheetContent ?? ''}>
      <div ref={menu} className={css.sheetPane} tabIndex={-1}>
        {!direct && pane !== 'root' && <button type="button" className={css.cell} onClick={back}>{t('menu.aria')}</button>}
        {renderPanel()}
      </div>
    </Sheet> : createPortal(<MenuSurface ref={menu} id={`${id}-menu`} data-model-menu="" data-model-popover=""
      className={clsx(css.pickerPopover, (detail || pane === 'root' || pane === 'effort') && css.settingsMenu)}
      style={jsPlacement
        ? { ...anchorStyle, position: 'fixed', right: 'auto', bottom: 'auto', margin: 0, justifySelf: 'auto', alignSelf: 'auto',
          ...(menuPos === null ? { visibility: 'hidden', left: 0, top: 0 } : { left: menuPos.left, top: menuPos.top }) }
        : anchorStyle}
      role={standalone ? 'dialog' : detail || pane === 'model' ? 'group' : 'menu'}
      aria-label={menuLabel} aria-busy={busy || state.status === 'loading'}
      tabIndex={detail ? -1 : undefined}>{renderPanel()}</MenuSurface>, document.body))}
    {toast !== null && <Toast key={toast.id} text={toast.text} anchor={root.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
      onDone={() => { setToast(null) }} />}
  </div>
}
