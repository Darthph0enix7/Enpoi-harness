/**
 * Advanced Host settings: the Web's General / Agent Models / Models /
 * Model groups / Agent presets / Orchestration / Permission pages reproduced
 * in the terminal without inventing local state.
 *
 * Every row is backed by the same owner Remote the Web page writes:
 * `enpoi-orchestration` settings (fleet personas, chains, UI preferences),
 * `llm/*` + `credentials/*` (providers and keys), `permissionPresets/*` +
 * `permission.defaultPreset` (mode scope is labelled explicitly), the
 * `agentPresets/*` registry and `settings/*` for orchestration parameters.
 * Secrets are rendered only as the Host's masked preview; a typed key is
 * never echoed into scrollback or logged.
 *
 * Mounted by Chat for the advanced page ids in `enpoi-admin-pages.ts`.
 */
import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import { Divider } from '../components/design-system/Divider.js'
import { truncateWidth } from '../sessions/format.js'
import { ADVANCED_HOST_SETTINGS_PAGES, HOST_SETTINGS_PAGES, compactTabStrip, type AdvancedHostSettingsPageId, type HostSettingsPageId } from '../adapter/enpoi-admin-pages.js'
import { ProviderAddDialog, ProviderDetailPanel } from './ProviderPanels.js'
import type { ChannelUi as Channel } from '../adapter/channel/ui-policy.js'
import {
  THEME_NAMESPACE,
  describeNamespace,
  mutateFenced,
  recordField,
  orchestrationValue,
  type SettingsNamespaceView,
} from '../adapter/enpoi-admin.js'
import {
  assignFleetPersona,
  buildFleetCategories,
  buildFleetRouteRows,
  chainMemberSelection,
  clearFleetPersona,
  deleteFleetChain,
  fleetEfforts,
  fleetRouteLabel,
  readFleetData,
  removeFleetChainLink,
  saveFleetChain,
  setFleetChainDisabled,
  setFleetPersonaText,
  setFleetRoleRetired,
  setFleetSeatVisible,
  toggleFleetFavorite,
  toggleFleetHidden,
  addFleetChainLink,
  addFleetChainSelector,
  moveFleetChainLink,
  removeFleetChainSelector,
  type FleetChain,
  type FleetData,
  type FleetModelSelection,
  type FleetRouteRow,
  type FleetSeat,
} from '../adapter/enpoi-fleet.js'
import { readHeavyCatalog, type HeavyManifest } from '../adapter/enpoi-heavy.js'
import {
  addProviderModel,
  clearProviderField,
  probeProvider,
  readProviderRows,
  removeProvider,
  setProviderCredential,
  setProviderField,
  unsetProviderCredential,
  type ProviderRow,
} from '../adapter/enpoi-providers.js'
import {
  ORCHESTRATION_GROUPS,
  createAuthoringPreset,
  deleteAuthoringPreset,
  getAuthoringPreset,
  listAgentPresets,
  listAuthoringPresets,
  readAgentPreset,
  readOrchestrationValues,
  resetOrchestrationGroup,
  selectAgentPreset,
  setOrchestrationValue,
  updateAuthoringPreset,
  type AuthoringPresetRow,
  type HostAgentPreset,
  type OrchestrationValues,
} from '../adapter/enpoi-orchestration.js'
import { fitKeyHints, KeyHelpOverlay, type KeyHint } from './settingsKeys.js'
import {
  permissionModeLabel,
  permissionModeNeedsConfirm,
  permissionScopeNote,
  readPermissionCatalog,
  readPermissionDefault,
  readSessionPermission,
  setPermissionDefault,
  setSessionPermission,
  type PermissionCatalog,
} from '../adapter/enpoi-permission.js'

type ThemeView = SettingsNamespaceView | undefined

interface AdvancedData {
  readonly fleet?: FleetData
  readonly providers?: readonly ProviderRow[]
  readonly heavy?: readonly HeavyManifest[]
  readonly values?: OrchestrationValues
  readonly presets?: readonly HostAgentPreset[]
  readonly authoring?: readonly AuthoringPresetRow[]
  readonly permission?: PermissionCatalog
  readonly permissionDefault?: string
  readonly sessionPermission?: string
  readonly theme?: ThemeView
  readonly errors: readonly string[]
}

interface Row {
  readonly id: string
  readonly label: string
  readonly detail?: string
  readonly header?: boolean
  readonly tone?: 'error' | 'warning' | 'success' | 'subtle'
  readonly activate?: () => void
  readonly secondary?: () => void
}

interface EditorState {
  readonly title: string
  readonly value: string
  readonly secret?: boolean
  readonly emptyLabel?: string
  /** Prefilled value is selected: the first typed character replaces it. */
  readonly selectAll?: boolean
  readonly commit: (value: string) => void
}

interface ChoiceOption {
  readonly label: string
  readonly detail?: string
  readonly value: string
}

interface ChoiceState {
  readonly title: string
  readonly hint?: string
  readonly options: readonly ChoiceOption[]
  readonly onPick: (value: string) => void
}

/** Wire protocols the Web's custom-provider card offers, in its order. */
const PROVIDER_PROTOCOLS: readonly ChoiceOption[] = [
  { value: 'openai-completions', label: 'OpenAI-compatible · chat completions', detail: 'most gateways' },
  { value: 'openai-responses', label: 'OpenAI · responses', detail: 'responses API' },
  { value: 'anthropic-messages', label: 'Anthropic · messages', detail: 'Claude-compatible' },
  { value: 'google-generative-ai', label: 'Google · generative AI', detail: 'Gemini-compatible' },
]

interface ConfirmState {
  readonly text: string
  readonly action: () => void
}

interface PickerTarget {
  readonly kind: 'seat' | 'chain-link' | 'new-chain'
  readonly id: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

async function loadAdvanced(sessionId: string, page: AdvancedHostSettingsPageId): Promise<AdvancedData> {
  // Poll only what the open page renders. The old all-sources read pulled nine
  // Host documents every 5 s even while the user was on one small page.
  const fleetPage = page === 'general' || page === 'fleet' || page === 'model-groups'
  const valuesPage = fleetPage || page === 'providers' || page === 'orchestration'
  const permissionPage = page === 'general' || page === 'mode'
  const results = await Promise.allSettled([
    fleetPage ? readFleetData() : Promise.resolve(undefined),
    page === 'providers' || page === 'general' ? readProviderRows() : Promise.resolve(undefined),
    valuesPage ? readOrchestrationValues() : Promise.resolve(undefined),
    page === 'presets' ? listAgentPresets() : Promise.resolve(undefined),
    page === 'mode' ? readPermissionCatalog() : Promise.resolve(undefined),
    permissionPage ? readPermissionDefault() : Promise.resolve(undefined),
    permissionPage ? readSessionPermission(sessionId) : Promise.resolve(undefined),
    page === 'general' ? describeNamespace(THEME_NAMESPACE) : Promise.resolve(undefined),
    page === 'presets' ? listAuthoringPresets() : Promise.resolve(undefined),
    page === 'providers' ? readHeavyCatalog().then(catalog => catalog.manifests) : Promise.resolve(undefined),
  ] as const)
  const errors: string[] = []
  const value = <T,>(index: number, fallback: T): T => {
    const result = results[index]
    if (result !== undefined && result.status === 'fulfilled') return result.value as T
    if (result !== undefined && result.status === 'rejected') errors.push(errorMessage(result.reason))
    return fallback
  }
  return {
    fleet: value<FleetData | undefined>(0, undefined),
    providers: value<readonly ProviderRow[] | undefined>(1, undefined),
    heavy: value<readonly HeavyManifest[] | undefined>(9, undefined),
    values: value<OrchestrationValues | undefined>(2, undefined),
    presets: value<readonly HostAgentPreset[] | undefined>(3, undefined),
    authoring: value<readonly AuthoringPresetRow[] | undefined>(8, undefined),
    permission: value<PermissionCatalog | undefined>(4, undefined),
    permissionDefault: value<string | undefined>(5, undefined),
    sessionPermission: value<string | undefined>(6, undefined),
    theme: value<ThemeView>(7, undefined),
    errors: [...new Set(errors)],
  }
}

function routeKey(selection: FleetModelSelection | null | undefined): string {
  return selection === null || selection === undefined ? '' : `${selection.provider}/${selection.model}`
}

function themePreferenceOf(view: ThemeView): string {
  const value = record(view?.value)
  return typeof value['preference'] === 'string' ? value['preference'] : 'system'
}

function nextTheme(value: string): string {
  return value === 'light' ? 'dark' : value === 'dark' ? 'system' : 'light'
}

/** Advanced Host settings screen. */
export function HostAdvanced({
  channel,
  page,
  onPage,
  onOpenHostPage,
  onTerminal,
  onClose,
  providerAddRequest = 0,
}: {
  channel: Channel
  page: AdvancedHostSettingsPageId
  onPage: (page: AdvancedHostSettingsPageId) => void
  /** Open a page owned by the other Host settings screen (Permissions,
   *  Capabilities, Tool groups, Skills, MCP, Plugins, Theme, Update). */
  onOpenHostPage?: (page: HostSettingsPageId) => void
  /** Open the TUI-local Terminal preferences (the TUI settings document). */
  onTerminal?: () => void
  onClose: () => void
  /** Monotonic request (from `/provider`, `/providers`, the picker row): the
   *  Providers page opens its Add dialog once per increment. */
  providerAddRequest?: number
}): React.ReactNode {
  const { columns, rows: terminalRows } = useTerminalSize()
  const sessionId = channel.sessionId
  const [data, setData] = React.useState<AdvancedData | undefined>(undefined)
  const [providerDetail, setProviderDetail] = React.useState<string | undefined>(undefined)
  const [providerAdd, setProviderAdd] = React.useState(false)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ text: string; tone: 'error' | 'success' | 'warning' } | undefined>(undefined)
  const [index, setIndex] = React.useState(0)
  const [editor, setEditor] = React.useState<EditorState | undefined>(undefined)
  const [choice, setChoice] = React.useState<ChoiceState | undefined>(undefined)
  const [choiceIndex, setChoiceIndex] = React.useState(0)
  const [confirm, setConfirm] = React.useState<ConfirmState | undefined>(undefined)
  const [picker, setPicker] = React.useState<{ target: PickerTarget; query: string; cursor: number; effort: string | undefined; favoritesOnly: boolean; expanded: ReadonlySet<string> } | undefined>(undefined)
  const [helpOpen, setHelpOpen] = React.useState(false)
  const pageStack = React.useRef<AdvancedHostSettingsPageId[]>([])
  const generation = React.useRef(0)

  const reload = React.useCallback(() => {
    const current = generation.current + 1
    generation.current = current
    setLoading(true)
    void loadAdvanced(sessionId, page).then(next => {
      if (generation.current !== current) return
      setData(next)
      setLoading(false)
    }).catch((error: unknown) => {
      if (generation.current !== current) return
      setLoading(false)
      setNotice({ text: errorMessage(error), tone: 'error' })
    })
  }, [sessionId, page])

  React.useEffect(() => { reload() }, [reload])
  // Consume each request once: navigating back to Providers later must not
  // reopen the Add dialog from a stale nonce.
  const seenProviderAddRequest = React.useRef(
    // A command that mounts straight on Providers (`/providers`) owns one
    // request to consume; mounting elsewhere consumes the current nonce so a
    // later General → Providers navigation never reopens the Add dialog.
    page === 'providers' ? providerAddRequest - 1 : providerAddRequest,
  )
  React.useEffect(() => {
    if (page !== 'providers' || providerAddRequest <= seenProviderAddRequest.current) return
    seenProviderAddRequest.current = providerAddRequest
    setProviderAdd(true)
  }, [page, providerAddRequest])

  /** Background read for Web→TUI convergence: no loading frame, no focus reset. */
  const silentGeneration = React.useRef(0)
  const refreshSilently = React.useCallback(() => {
    const current = silentGeneration.current + 1
    silentGeneration.current = current
    void loadAdvanced(sessionId, page).then(next => {
      if (silentGeneration.current === current) setData(next)
    }).catch(() => undefined)
  }, [sessionId, page])
  const settingsRevision = channel.settingsRevision ?? 0
  // Event-driven refresh: the Host emits `settings/document-updated` (the Web
  // subscribes to the same event). A slow poll remains for a dropped socket.
  React.useEffect(() => {
    // A detail/add panel owns the screen and reloads itself after its own
    // writes; the page refresh would otherwise steal focus mid-edit.
    if (settingsRevision > 0 && providerDetail === undefined && !providerAdd) refreshSilently()
  }, [settingsRevision, refreshSilently, providerDetail, providerAdd])
  React.useEffect(() => {
    const timer = setInterval(() => {
      if (providerDetail === undefined && !providerAdd) refreshSilently()
    }, 30_000)
    return () => clearInterval(timer)
  }, [refreshSilently, providerDetail, providerAdd])

  const run = React.useCallback((label: string, write: () => Promise<unknown>) => {
    setConfirm(undefined)
    setBusy(true)
    setNotice({ text: `${label}…`, tone: 'warning' })
    void write().then(() => {
      setBusy(false)
      setNotice({ text: `${label}: saved`, tone: 'success' })
      reload()
    }).catch((error: unknown) => {
      setBusy(false)
      setNotice({ text: `${label}: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [reload])

  const ask = React.useCallback((text: string, action: () => void) => setConfirm({ text, action }), [])

  /** Probe one provider; unlike a write, the notice is the result itself. */
  const probe = React.useCallback((row: ProviderRow) => {
    setBusy(true)
    setNotice({ text: `probing ${row.provider}…`, tone: 'warning' })
    void probeProvider(row).then(result => {
      setBusy(false)
      if (result.ok) setNotice({ text: `probe ${row.provider}: ${result.models.length} models${result.models[0] === undefined ? '' : ` · first ${result.models[0].id}`}`, tone: 'success' })
      else setNotice({ text: `probe ${row.provider}: ${result.message ?? 'refused'}`, tone: 'error' })
    }).catch(error => {
      setBusy(false)
      setNotice({ text: `probe ${row.provider}: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [])

  /** Navigate to a page, remembering the current one for Esc. */
  const navigate = React.useCallback((next: AdvancedHostSettingsPageId): void => {
    if (next === page) return
    pageStack.current.push(page)
    setIndex(0)
    setEditor(undefined)
    setPicker(undefined)
    setChoice(undefined)
    setHelpOpen(false)
    onPage(next)
  }, [onPage, page])

  const goPage = (delta: number): void => {
    const at = ADVANCED_HOST_SETTINGS_PAGES.findIndex(entry => entry.id === page)
    const next = ADVANCED_HOST_SETTINGS_PAGES[(at + delta + ADVANCED_HOST_SETTINGS_PAGES.length) % ADVANCED_HOST_SETTINGS_PAGES.length]
    if (next === undefined) return
    navigate(next.id)
  }

  /** Esc: a previous page when one was navigated to, otherwise leave to chat. */
  const back = React.useCallback((): void => {
    const previous = pageStack.current.pop()
    if (previous === undefined) { onClose(); return }
    setIndex(0)
    setEditor(undefined)
    setPicker(undefined)
    setChoice(undefined)
    setConfirm(undefined)
    setHelpOpen(false)
    onPage(previous)
  }, [onClose, onPage])

  const fleet = data?.fleet
  const personas = fleet?.personas ?? {}

  // ── provider actions ─────────────────────────────────────────────────────
  const providerRows = data?.providers ?? []

  const providerActions = React.useCallback((row: ProviderRow): void => {
    if (row.credentialRef !== undefined) {
      setEditor({
        title: `API key for ${row.credentialRef}`,
        value: '',
        secret: true,
        commit: (value) => {
          if (value.trim() === '') return
          run(`key ${row.provider}`, () => setProviderCredential(row.credentialRef!, value.trim()))
        },
      })
    } else {
      setNotice({ text: `${row.provider} uses provider-native authentication; no API key reference is declared`, tone: 'warning' })
    }
  }, [run])

  const beginAddGroup = React.useCallback(() => {
    setEditor({
      title: 'New model group id',
      value: '',
      commit: (id) => {
        const groupId = id.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '-')
        if (groupId === '') return
        setPicker({ target: { kind: 'new-chain', id: groupId }, query: '', cursor: 0, effort: undefined, favoritesOnly: false, expanded: new Set() })
      },
    })
  }, [])

  const beginAddSelector = React.useCallback((chain: FleetChain): void => {
    const base = {
      label: chain.label,
      links: chain.links,
      selectors: chain.selectors,
      disabled: chain.disabled,
      ...(chain.attempts === undefined ? {} : { attempts: chain.attempts }),
      ...(chain.onCut === undefined ? {} : { onCut: chain.onCut }),
    }
    const add = (when: Record<string, unknown>, label: string): void => {
      run(`selector ${chain.id}`, () => addFleetChainSelector(chain.id, { when, adopt: true, label }, base))
    }
    setChoiceIndex(0)
    setChoice({
      title: `Add selector rule to ${chain.id}`,
      hint: 'The rule is evaluated against the live catalogue on every resolve (same selector engine as the Web).',
      options: [
        { value: 'free', label: 'Free, tool-capable, ≥64k context', detail: 'the shipped Free group rule' },
        { value: 'zero', label: 'Zero price', detail: 'free-of-charge routes only' },
        { value: 'tools', label: 'Supports tools' },
        { value: 'vision', label: 'Supports vision' },
        { value: 'reasoning', label: 'Supports reasoning' },
        { value: 'notraining', label: 'No training on inputs' },
        { value: 'long', label: 'At least 64k context' },
        { value: 'custom', label: 'Custom JSON predicate', detail: 'e.g. {"zeroPrice":true,"tools":true}' },
      ],
      onPick: (picked) => {
        setChoice(undefined)
        if (picked === 'free') add({ zeroPrice: true, tools: true, gated: false, visible: true, minContextWindow: 65_536 }, 'Free · tools · ≥64k')
        else if (picked === 'zero') add({ zeroPrice: true }, 'Zero price')
        else if (picked === 'tools') add({ tools: true }, 'Tools')
        else if (picked === 'vision') add({ vision: true }, 'Vision')
        else if (picked === 'reasoning') add({ reasoning: true }, 'Reasoning')
        else if (picked === 'notraining') add({ noTraining: true }, 'No training')
        else if (picked === 'long') add({ minContextWindow: 65_536 }, '≥64k context')
        else {
          setEditor({
            title: 'Selector predicate JSON',
            value: '',
            emptyLabel: 'a JSON object of catalogue predicates',
            commit: (text) => {
              try {
                const parsed = JSON.parse(text) as unknown
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('must be a JSON object')
                add(parsed as Record<string, unknown>, `Custom ${text.trim()}`)
              } catch (error) {
                setNotice({ text: `selector JSON: ${errorMessage(error)}`, tone: 'error' })
              }
            },
          })
        }
      },
    })
  }, [run])

  // ── model picker rows ───────────────────────────────────────────────────
  const pickerTarget = picker?.target
  const pickerRows = React.useMemo<FleetRouteRow[]>(() => fleet === undefined || picker === undefined
    ? []
    : buildFleetRouteRows(fleet, picker.query, { favoritesOnly: picker.favoritesOnly }), [fleet, picker])
  const pickerVisible = React.useMemo<FleetRouteRow[]>(() => {
    if (picker === undefined) return []
    const querying = picker.query.trim() !== ''
    let providerExpanded = true
    const out: FleetRouteRow[] = []
    for (const row of pickerRows) {
      if (row.kind === 'header' && row.id.startsWith('provider-header:')) {
        const provider = row.id.slice('provider-header:'.length)
        providerExpanded = querying || picker.expanded.has(provider)
        out.push(row)
        continue
      }
      if (row.kind === 'header') {
        providerExpanded = true
        out.push(row)
        continue
      }
      if (!providerExpanded) continue
      out.push(row)
    }
    return out
  }, [picker, pickerRows])
  const pickerClamped = Math.min(picker?.cursor ?? 0, Math.max(0, pickerVisible.length - 1))
  const pickerFocus = pickerVisible[pickerClamped]
  const pickerEfforts = fleet === undefined || pickerFocus?.provider === undefined || pickerFocus.model === undefined
    ? []
    : fleetEfforts(fleet, pickerFocus.provider, pickerFocus.model)

  const openPickerForSeat = (seat: FleetSeat): void => {
    setPicker({ target: { kind: 'seat', id: seat.id }, query: '', cursor: 0, effort: undefined, favoritesOnly: false, expanded: new Set() })
  }

  const toggleProviderHeader = (row: FleetRouteRow): void => {
    if (!row.id.startsWith('provider-header:') || picker === undefined) return
    const provider = row.id.slice('provider-header:'.length)
    const next = new Set(picker.expanded)
    if (next.has(provider)) next.delete(provider)
    else next.add(provider)
    setPicker({ ...picker, expanded: next })
  }

  const confirmPicker = (): void => {
    if (picker === undefined || pickerFocus === undefined || fleet === undefined) return
    if (pickerFocus.kind === 'header') {
      toggleProviderHeader(pickerFocus)
      return
    }
    if (pickerFocus.provider === undefined || pickerFocus.model === undefined) return
    const selection: FleetModelSelection = {
      provider: pickerFocus.provider,
      model: pickerFocus.model,
      ...(pickerFocus.chain === undefined ? {} : { chain: pickerFocus.chain }),
      ...(picker.effort === undefined ? {} : { reasoningEffort: picker.effort }),
    }
    const target = picker.target
    setPicker(undefined)
    if (target.kind === 'seat') {
      run(`assign ${target.id}`, () => assignFleetPersona(target.id, selection))
    } else if (target.kind === 'chain-link') {
      const chain = fleet.chains.find(entry => entry.id === target.id)
      run(`add link ${target.id}`, () => addFleetChainLink(target.id, { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }) }, chain))
    } else {
      run(`create group ${target.id}`, () => saveFleetChain({
        id: target.id,
        label: target.id,
        links: [{ provider: selection.provider, model: selection.model, ...(selection.reasoningEffort === undefined ? {} : { effort: selection.reasoningEffort }) }],
      }))
    }
  }

  // ── page rows ───────────────────────────────────────────────────────────
  const generalRows = React.useMemo<Row[]>(() => {
    if (data === undefined) return []
    const preference = themePreferenceOf(data.theme)
    const sessionMode = data.sessionPermission ?? 'unknown'
    return [
      { id: 'mode-session', label: 'Current session mode', detail: `${permissionModeLabel(sessionMode)} · ${permissionScopeNote('session')}`, activate: () => navigate('mode') },
      { id: 'mode-default', label: 'Default permission mode', detail: `${permissionModeLabel(data.permissionDefault ?? 'unknown')} · ${permissionScopeNote('default')}`, activate: () => navigate('mode') },
      {
        id: 'theme',
        label: 'Host theme preference',
        detail: `${preference} · TUI palette: ${preference === 'light' ? 'light' : preference === 'dark' ? 'dark' : 'auto'}`,
        activate: () => run('host theme', () => mutateFenced(THEME_NAMESPACE, () => [{ op: 'set', path: ['preference'], value: nextTheme(preference) }])),
      },
      { id: 'skin', label: 'Skin Center', detail: 'web skins/wallpapers are client assets; the TUI maps the host theme to /theme', tone: 'subtle' },
      { id: 'fleet', label: 'Model fleet', detail: `${fleet === undefined ? 'unavailable' : 'per-role routing'} · providers, groups, effort`, activate: () => navigate('fleet') },
      { id: 'providers', label: 'Providers', detail: `${providerRows.filter(row => row.configured).length} configured · keys write-only`, activate: () => navigate('providers') },
      { id: 'groups', label: 'Model groups', detail: `${fleet?.chains.length ?? 0} groups · members editable`, activate: () => navigate('model-groups') },
      { id: 'presets', label: 'Agent presets', detail: 'host roster and authoring presets', activate: () => navigate('presets') },
      { id: 'orchestration', label: 'Orchestration', detail: 'subagent, oracle, roundtable and guardian parameters', activate: () => navigate('orchestration') },
      { id: 'more-header', label: 'More Host settings', header: true },
      ...(onOpenHostPage === undefined ? [] : HOST_SETTINGS_PAGES.map(page => ({
        id: `host:${page.id}`,
        label: page.label,
        detail: page.description,
        activate: () => onOpenHostPage(page.id),
      }))),
      ...(onTerminal === undefined ? [] : [{
        id: 'terminal',
        label: 'Terminal',
        detail: 'TUI-local preferences: theme palette, side panel, keys, status bar',
        activate: onTerminal,
      }]),
      { id: 'scope', label: 'Scope', detail: 'fleet, groups and credentials are global; permission mode has session and default scopes', tone: 'subtle' as const },
    ]
  }, [data, fleet, navigate, providerRows, run, onOpenHostPage, onTerminal])

  const fleetRows = React.useMemo<Row[]>(() => {
    if (fleet === undefined) return []
    const out: Row[] = []
    for (const category of buildFleetCategories(fleet)) {
      out.push({ id: `header:${category.key}`, label: category.title, header: true })
      for (const seat of category.seats) {
        const selection = personas[seat.id] ?? null
        const state = selection === null
          ? seat.defaultLabel ?? 'inherit'
          : selection.chain === undefined
            ? fleetRouteLabel(selection)
            : selection.provider === '' && selection.model === ''
              ? `group ${fleet.chains.find(entry => entry.id === selection.chain)?.label ?? selection.chain}`
              : `group ${fleet.chains.find(entry => entry.id === selection.chain)?.label ?? selection.chain} · ${fleetRouteLabel(selection)}`
        out.push({
          id: `seat:${seat.id}`,
          label: seat.name,
          detail: `${seat.id} · ${state}${seat.retired ? ' · retired' : ''}${seat.seat ? '' : ' · no seat'}`,
          ...(seat.retired ? { tone: 'subtle' as const } : {}),
          activate: () => openPickerForSeat(seat),
          secondary: selection === null ? undefined : () => run(`clear ${seat.id}`, () => clearFleetPersona(seat.id)),
        })
      }
    }
    return out
  }, [fleet, personas, run])

  // The Web Models list is CONFIGURED providers only; the full directory is
  // reached through the pinned Add Provider row. Deriving `configured` here is
  // readProviderRows' job (settings namespace + profile path), exactly the
  // Web store's rule, so a registered-only route can never look configured.
  const configuredProviders = React.useMemo(() => providerRows.filter(row => row.configured), [providerRows])
  const providerRow = React.useCallback((row: ProviderRow): Row => ({
    id: `provider:${row.provider}`,
    label: row.displayName ?? row.name,
    detail: [
      row.provider,
      'configured',
      row.active ? 'active' : 'dormant',
      `${row.models} models`,
      row.keyless ? 'keyless' : row.credentialRef === undefined ? 'native auth' : row.credential?.configured === true ? `key ${row.credential.masked ?? 'configured'}` : 'key missing',
      ...(row.api === undefined ? [] : [row.api]),
      ...(row.baseURL === undefined ? [] : [row.baseURL]),
      ...(row.error === undefined ? [] : [`error: ${row.error}`]),
    ].join(' · '),
    tone: row.error === undefined ? undefined : 'error' as const,
    activate: () => setProviderDetail(row.provider),
    secondary: () => probe(row),
  }), [probe])
  const providerPageRows = React.useMemo<Row[]>(() => {
    const heavyIds = new Set((data?.heavy ?? []).map(manifest => manifest.id))
    const mainstream = configuredProviders.filter(row => !heavyIds.has(row.provider))
    const heavy = configuredProviders.filter(row => heavyIds.has(row.provider))
    return [
      {
        id: 'add-provider',
        label: '+ Add provider',
        detail: 'browse the Web Models directory, including self-hosted / heavy providers',
        tone: 'success',
        activate: () => setProviderAdd(true),
      },
      { id: 'configured-header', label: `Configured providers (${configuredProviders.length})`, header: true },
      ...mainstream.map(providerRow),
      ...heavy.length === 0 ? [] : [
        { id: 'heavy-header', label: `Self-hosted / heavy (${heavy.length})`, header: true },
        ...heavy.map(providerRow),
      ],
    ]
  }, [configuredProviders, data?.heavy, providerRow])

  const modelGroupRows = React.useMemo<Row[]>(() => {
    if (fleet === undefined) return []
    const out: Row[] = []
    for (const chain of fleet.chains) {
      out.push({
        id: `chain:${chain.id}`,
        label: `${chain.label}${chain.disabled ? ' (disabled)' : ''}`,
        detail: `${chain.id} · ${chain.members.length} members · ${chain.source}${chain.overridesBuiltin ? ' · overrides built-in' : ''}`,
        tone: chain.disabled ? 'subtle' : undefined,
        activate: () => { if (picker === undefined) setPicker({ target: { kind: 'chain-link', id: chain.id }, query: '', cursor: 0, effort: undefined, favoritesOnly: false, expanded: new Set() }) },
        secondary: () => run(`disable ${chain.id}`, () => setFleetChainDisabled(chain.id, !chain.disabled)),
      })
      for (const [at, link] of chain.links.entries()) {
        out.push({
          id: `link:${chain.id}:${at}`,
          label: `↳ ${link.provider}/${link.model}`,
          detail: link.effort === undefined ? 'explicit member' : `explicit member · ${link.effort}`,
          secondary: () => run(`remove ${link.model}`, () => removeFleetChainLink(chain.id, at)),
        })
      }
      for (const [at, raw] of chain.selectors.entries()) {
        const selector = record(raw)
        const when = record(selector['when'])
        const label = typeof selector['label'] === 'string' && selector['label'] !== ''
          ? selector['label']
          : Object.entries(when).map(([key, value]) => `${key}=${String(value)}`).join(' ')
        out.push({
          id: `selector:${chain.id}:${at}`,
          label: `⌁ ${label}`,
          detail: `selector rule · adopt ${selector['adopt'] === false ? 'off' : 'on'} · re-evaluated against the live catalogue`,
          tone: 'subtle',
          secondary: () => ask(`Remove selector rule "${label}" from ${chain.id}?`, () => run(`remove selector ${chain.id}`, () => removeFleetChainSelector(chain.id, at))),
        })
      }
      const explicit = new Set(chain.links.map(link => `${link.provider}/${link.model}`))
      for (const [at, link] of chain.members.entries()) {
        if (explicit.has(`${link.provider}/${link.model}`)) continue
        out.push({
          id: `member:${chain.id}:${at}`,
          label: `↳ ${link.provider}/${link.model}`,
          detail: 'resolved by selector · read-only',
          tone: 'subtle',
        })
      }
    }
    return out
  }, [ask, fleet, picker, run])

  const presetRows = React.useMemo<Row[]>(() => {
    const rows = data?.authoring
    if (rows === undefined) {
      // A Host whose private authoring route is absent still exposes the
      // selection roster; show it read-only instead of hiding the page.
      return (data?.presets ?? []).map(preset => ({
        id: `preset:${preset.id}`,
        label: preset.name ?? preset.id,
        detail: `${preset.id}${preset.isDefault ? ' · default' : ''}${preset.broken === undefined ? '' : ` · broken: ${preset.broken}`}`,
        tone: preset.broken === undefined ? undefined : 'error',
        activate: () => {
          if (preset.broken !== undefined) { setNotice({ text: `${preset.id} cannot compose: ${preset.broken}`, tone: 'error' }); return }
          ask(`Select preset ${preset.id} for this session?`, () => run(`preset ${preset.id}`, () => selectAgentPreset(sessionId, preset.id)))
        },
        secondary: () => run(`read ${preset.id}`, async () => {
          const doc = await readAgentPreset(preset.id)
          setNotice({ text: `${preset.id}: ${(doc.content ?? '').split('\n').slice(0, 3).join(' / ')}`, tone: 'warning' })
        }),
      }))
    }
    return rows.map(row => {
      const roster = data?.presets?.find(preset => preset.id === row.id)
      const current = channel.agentPreset === row.id
      return {
        id: `preset:${row.id}`,
        label: row.name,
        detail: [
          row.id,
          row.builtIn ? 'built-in' : 'user',
          current ? 'current' : '',
          row.suffixChars === 0 ? '' : `persona ${row.suffixChars} chars`,
          roster?.isDefault === true ? 'default' : '',
          roster?.broken === undefined ? '' : `broken: ${roster.broken}`,
        ].filter(Boolean).join(' · '),
        tone: roster?.broken === undefined ? (row.disabled ? 'subtle' : undefined) : 'error',
        activate: () => {
          if (roster?.broken !== undefined) { setNotice({ text: `${row.id} cannot compose: ${roster.broken}`, tone: 'error' }); return }
          ask(`Select preset ${row.id} for this session?`, () => run(`preset ${row.id}`, () => selectAgentPreset(sessionId, row.id)))
        },
        secondary: () => run(`read ${row.id}`, async () => {
          const doc = await readAgentPreset(row.id)
          setNotice({ text: `${row.id}: ${(doc.content ?? '').split('\n').slice(0, 3).join(' / ')}`, tone: 'warning' })
        }),
      }
    })
  }, [data?.authoring, data?.presets, channel.agentPreset, sessionId, run, ask])

  const beginCreatePreset = React.useCallback((base: string) => {
    const builtIn = (data?.authoring ?? []).filter(row => row.builtIn).map(row => row.id)
    setEditor({
      title: `Base preset id (${builtIn.join(', ')})`,
      value: base,
      emptyLabel: 'clone a built-in preset',
      commit: (baseId) => {
        const chosen = baseId.trim()
        if (chosen === '') { setNotice({ text: 'a base preset id is required', tone: 'warning' }); return }
        setEditor({
          title: 'New preset id',
          value: '',
          commit: (id) => {
            const presetId = id.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-')
            if (presetId === '') return
            setEditor({
              title: 'Preset name',
              value: presetId,
              commit: (name) => {
                setEditor({
                  title: 'Description (optional)',
                  value: '',
                  commit: (description) => {
                    setEditor({
                      title: 'Persona suffix',
                      value: '',
                      commit: (suffix) => {
                        if (suffix.trim() === '') { setNotice({ text: 'a persona suffix is required by the Web authoring contract', tone: 'warning' }); return }
                        run(`create preset ${presetId}`, () => createAuthoringPreset({ base: chosen, id: presetId, name: name.trim(), description: description.trim(), suffix }))
                      },
                    })
                  },
                })
              },
            })
          },
        })
      },
    })
  }, [data?.authoring, run])

  const beginEditPreset = React.useCallback((row: AuthoringPresetRow) => {
    if (row.builtIn) { setNotice({ text: `${row.id} is a built-in preset; create a clone to edit it`, tone: 'warning' }); return }
    setBusy(true)
    void getAuthoringPreset(row.id).then(detail => {
      setBusy(false)
      setEditor({
        title: `${row.id} name`,
        value: detail.name,
        commit: (name) => {
          setEditor({
            title: `${row.id} description`,
            value: detail.description,
            commit: (description) => {
              setEditor({
                title: `${row.id} persona suffix`,
                value: detail.suffix,
                commit: (suffix) => run(`update preset ${row.id}`, () => updateAuthoringPreset({ id: row.id, name: name.trim(), description: description.trim(), suffix })),
              })
            },
          })
        },
      })
    }).catch(error => {
      setBusy(false)
      setNotice({ text: `read ${row.id}: ${errorMessage(error)}`, tone: 'error' })
    })
  }, [run])
  const orchestrationRows = React.useMemo<Row[]>(() => {
    const values = data?.values
    if (values === undefined) return []
    const out: Row[] = []
    for (const [group, rows] of Object.entries(ORCHESTRATION_GROUPS)) {
      out.push({ id: `ogroup:${group}`, label: group, header: true })
      for (const row of rows) {
        const value = values[group]?.[row.key]
        out.push({
          id: `oparam:${group}:${row.key}`,
          label: row.label,
          detail: `${row.key} · ${typeof value === 'boolean' ? (value ? 'on' : 'off') : row.kind === 'select' ? String(value ?? '—') : row.format === undefined ? String(value ?? '—') : row.format(Number(value ?? 0))} · ${row.hint}`,
          activate: () => {
            if (row.kind === 'boolean') {
              run(`${group}.${row.key}`, () => setOrchestrationValue(group, row.key, !(value === true)))
              return
            }
            if (row.kind === 'select') {
              setChoice({
                title: `${group}.${row.key}`,
                hint: row.hint,
                options: (row.options ?? []).map(option => ({
                  label: option.label,
                  detail: option.value === value ? 'current' : undefined,
                  value: option.value,
                })),
                onPick: (next) => { run(`${group}.${row.key}`, () => setOrchestrationValue(group, row.key, next)) },
              })
              return
            }
            setEditor({
              title: `${group}.${row.key}`,
              value: '',
              emptyLabel: `current ${String(value ?? '—')}`,
              commit: (next) => {
                if (next.trim() === '') return
                const parsed = Number(next)
                if (!Number.isFinite(parsed)) { setNotice({ text: `${row.key}: not a number`, tone: 'error' }); return }
                const clamped = Math.min(row.max ?? parsed, Math.max(row.min ?? parsed, parsed))
                run(`${group}.${row.key}`, () => setOrchestrationValue(group, row.key, clamped))
              },
            })
          },
          secondary: () => ask(`Reset ${group} to defaults?`, () => run(`reset ${group}`, () => resetOrchestrationGroup(group))),
        })
      }
    }
    return out
  }, [data?.values, run, ask])

  const modeRows = React.useMemo<Row[]>(() => {
    const snapshot = data
    const catalog = snapshot?.permission
    if (snapshot === undefined || catalog === undefined) return []
    const current = snapshot.sessionPermission
    const selectedDefault = snapshot.permissionDefault ?? catalog.defaultPreset
    const out: Row[] = [{ id: 'session-header', label: `This session (${permissionModeLabel(current ?? 'unknown')})`, header: true }]
    for (const option of catalog.options) {
      out.push({
        id: `session:${option.value}`,
        label: permissionModeLabel(option.value, option.name),
        detail: `${option.description ?? ''}${option.value === current ? ' · current' : ''}`.trim(),
        ...(option.value === current ? { tone: 'success' as const } : {}),
        activate: () => {
          const apply = (): void => run(`session mode ${option.value}`, async () => {
            const applied = await setSessionPermission(sessionId, option.value)
            setNotice({ text: `session mode: ${permissionModeLabel(applied)} · this session only`, tone: 'success' })
          })
          if (permissionModeNeedsConfirm(option.value)) ask(`Enable ${permissionModeLabel(option.value)} for this session?`, apply)
          else apply()
        },
      })
    }
    out.push({ id: 'default-header', label: `Default for new sessions (${permissionModeLabel(selectedDefault)})`, header: true })
    for (const option of catalog.options.filter(entry => entry.defaultEligible)) {
      out.push({
        id: `default:${option.value}`,
        label: permissionModeLabel(option.value, option.name),
        detail: `${option.value === selectedDefault ? 'current default · ' : ''}${permissionScopeNote('default')}`,
        ...(option.value === selectedDefault ? { tone: 'success' as const } : {}),
        activate: () => {
          const apply = (): void => run(`default mode ${option.value}`, async () => {
            await setPermissionDefault(option.value)
            setNotice({ text: `default mode: ${permissionModeLabel(option.value)} · new sessions only`, tone: 'success' })
          })
          if (permissionModeNeedsConfirm(option.value)) ask(`Make ${permissionModeLabel(option.value)} the default for new sessions?`, apply)
          else apply()
        },
      })
    }
    return out
  }, [data?.permission, data?.sessionPermission, data?.permissionDefault, sessionId, run, ask])

  const pageRows: readonly Row[] = page === 'general' ? generalRows
    : page === 'fleet' ? fleetRows
      : page === 'providers' ? providerPageRows
        : page === 'model-groups' ? modelGroupRows
          : page === 'presets' ? presetRows
            : page === 'orchestration' ? orchestrationRows
              : modeRows

  const selectable = data === undefined ? [] : pageRows.filter(row => row.header !== true)
  const clamped = Math.min(index, Math.max(0, selectable.length - 1))
  const selected = selectable[clamped]

  const openSharedPickerForChain = (chain: FleetChain): void => {
    setPicker({ target: { kind: 'chain-link', id: chain.id }, query: '', cursor: 0, effort: undefined, favoritesOnly: false, expanded: new Set() })
  }

  // ── input ───────────────────────────────────────────────────────────────
  useInput((input, key) => {
    if (providerDetail !== undefined || providerAdd) return
    if (helpOpen) {
      if (key.escape || input === '?') setHelpOpen(false)
      return
    }
    if (confirm !== undefined) {
      if (key.return || input === 'y') {
        const action = confirm.action
        setConfirm(undefined)
        action()
      } else if (key.escape || input === 'n' || input === 'q') {
        setConfirm(undefined)
      }
      return
    }
    if (choice !== undefined) {
      if (key.escape) { setChoice(undefined); return }
      if (key.upArrow) { setChoiceIndex(index => Math.max(0, index - 1)); return }
      if (key.downArrow) { setChoiceIndex(index => Math.min(Math.max(0, choice.options.length - 1), index + 1)); return }
      if (key.return) {
        const option = choice.options[choiceIndex]
        setChoice(undefined)
        if (option !== undefined) choice.onPick(option.value)
        return
      }
      return
    }
    if (editor !== undefined) {
      if (key.return) {
        const value = editor.value
        setEditor(undefined)
        editor.commit(value)
      } else if (key.escape) {
        setEditor(undefined)
      } else if (key.backspace || key.delete) {
        setEditor(state => state === undefined ? undefined : {
          ...state,
          value: state.selectAll === true ? '' : state.value.slice(0, -1),
          selectAll: false,
        })
      } else if (!key.ctrl && !key.meta && input !== '' && !key.return) {
        const typed = input.replace(/\p{Cc}/gu, '')
        if (typed !== '') setEditor(state => state === undefined ? undefined : {
          ...state,
          value: state.selectAll === true ? typed : state.value + typed,
          selectAll: false,
        })
      }
      return
    }
    if (picker !== undefined) {
      if (key.escape) { setPicker(undefined); return }
      if (key.upArrow) { setPicker(state => state === undefined ? undefined : { ...state, cursor: Math.max(0, Math.min(state.cursor, pickerVisible.length - 1) - 1) }); return }
      if (key.downArrow) { setPicker(state => state === undefined ? undefined : { ...state, cursor: Math.min(Math.max(0, pickerVisible.length - 1), state.cursor + 1) }); return }
      if (key.leftArrow || key.rightArrow) {
        const values = [undefined, ...pickerEfforts.map(entry => entry.id)]
        const at = values.findIndex(value => value === picker.effort)
        const next = values[(Math.max(0, at) + (key.leftArrow ? -1 : 1) + values.length * 2) % values.length]
        setPicker(state => state === undefined ? undefined : { ...state, effort: next })
        return
      }
      if (key.ctrl && input === 'f') { setPicker(state => state === undefined ? undefined : { ...state, favoritesOnly: !state.favoritesOnly, cursor: 0 }); return }
      if (key.ctrl && (input === 'p' || input === 'h') && pickerFocus?.provider !== undefined && pickerFocus.model !== undefined) {
        const provider = pickerFocus.provider
        const model = pickerFocus.model
        run(`${input === 'p' ? 'favorite' : 'hide'} ${model}`, () => input === 'p' ? toggleFleetFavorite(provider, model) : toggleFleetHidden(provider, model))
        return
      }
      if (key.return) { confirmPicker(); return }
      if (key.backspace || key.delete) {
        setPicker(state => state === undefined ? undefined : { ...state, query: state.query.slice(0, -1), cursor: 0 })
        return
      }
      if (!key.ctrl && !key.meta && input !== '') {
        const typed = input.replace(/\p{Cc}/gu, '')
        if (typed !== '') setPicker(state => state === undefined ? undefined : { ...state, query: state.query + typed, cursor: 0 })
        return
      }
      return
    }
    if (key.tab) { goPage(key.shift ? -1 : 1); return }
    if (input === '?') { setHelpOpen(true); return }
    if (key.escape) { back(); return }
    if (data === undefined) return
    if (key.upArrow) { setIndex(Math.max(0, clamped - 1)); return }
    if (key.downArrow) { setIndex(Math.min(Math.max(0, selectable.length - 1), clamped + 1)); return }
    if (key.return || input === ' ') { selected?.activate?.(); return }
    // Ctrl/Meta chords belong to the global keymap (e.g. Ctrl+B opens the
    // side panel); a plain-letter page shortcut must not swallow them.
    if (key.ctrl || key.meta) return
    if (input === 'x' && page !== 'model-groups') { selected?.secondary?.(); return }
    if (input === 'r') { reload(); return }
    if (page === 'providers') {
      // `a` is reachable even on an empty list: adding the first provider must
      // not require an existing row to select.
      if (input === 'a') { setProviderAdd(true); return }
      const row = providerRows.find(entry => `provider:${entry.provider}` === selected?.id)
      if (row === undefined) return
      if (input === 'k') { providerActions(row); return }
      if (input === 'u') {
        if (row.credentialRef === undefined) { setNotice({ text: `${row.provider} declares no credential reference to unset`, tone: 'warning' }); return }
        run(`unset ${row.credentialRef}`, () => unsetProviderCredential(row.credentialRef!))
        return
      }
      if (input === 't') { probe(row); return }
      const wholeSection = row.settingsPath.length === 0
      if ((input === 'n' || input === 'p' || input === 'b' || input === 'm') && wholeSection) {
        setNotice({ text: `${row.provider} is a whole-section provider; its profile is deployment configuration, not an editable row`, tone: 'warning' })
        return
      }
      if (input === 'n') {
        setEditor({ title: `${row.provider} display name`, value: row.displayName ?? '', selectAll: true, emptyLabel: 'typing replaces · blank = provider id', commit: (value) => {
          run(`name ${row.provider}`, () => value.trim() === '' ? clearProviderField(row, 'displayName') : setProviderField(row, 'displayName', value.trim()))
        } })
        return
      }
      if (input === 'p') {
        const at = PROVIDER_PROTOCOLS.findIndex(option => option.value === row.api)
        setChoiceIndex(Math.max(0, at))
        setChoice({
          title: `${row.provider} wire protocol`,
          hint: 'Same protocol presets as the Web custom-provider card.',
          options: PROVIDER_PROTOCOLS,
          onPick: (value) => {
            setChoice(undefined)
            run(`protocol ${row.provider}`, () => setProviderField(row, 'api', value))
          },
        })
        return
      }
      if (input === 'b') {
        setEditor({ title: `${row.provider} base URL`, value: row.baseURL ?? '', emptyLabel: 'blank unsets', commit: (value) => {
          run(`base URL ${row.provider}`, () => value.trim() === '' ? clearProviderField(row, 'baseURL') : setProviderField(row, 'baseURL', value.trim()))
        } })
        return
      }
      if (input === 'm') {
        setEditor({ title: `${row.provider} add model id`, value: '', commit: (value) => {
          run(`model ${row.provider}`, () => addProviderModel(row, value))
        } })
        return
      }
      if (input === 'd') {
        if (!row.removable) {
          setNotice({ text: row.settingsPath.length === 0 ? `${row.provider} is a whole-section provider; its profile is deployment configuration` : `${row.provider} has no user profile to remove`, tone: 'warning' })
          return
        }
        ask(`Remove provider ${row.provider}? Its stored key is removed too.`, () => run(`remove ${row.provider}`, () => removeProvider(row)))
        return
      }
    }
    if (page === 'model-groups') {
      // `a` must work with no group selected (the first group is the hardest
      // one to create); today it was guarded behind an existing row.
      if (input === 'a') { beginAddGroup(); return }
      const row = modelGroupRows.find(entry => entry.id === selected?.id)
      if (row === undefined) return
      const parts = row.id.split(':')
      const chainId = parts[0] === 'chain' || parts[0] === 'link' || parts[0] === 'selector' ? parts[1] : undefined
      const chain = chainId === undefined ? undefined : fleet?.chains.find(entry => entry.id === chainId)
      if (chain !== undefined) {
        if (parts[0] === 'chain') {
          if (input === 'l') { openSharedPickerForChain(chain); return }
          if (input === 's') { beginAddSelector(chain); return }
          if (input === 'e') {
            setEditor({ title: `${chain.id} label`, value: chain.label, commit: (label) => {
              run(`label ${chain.id}`, () => saveFleetChain({ id: chain.id, label: label.trim() === '' ? chain.id : label.trim(), links: chain.links, selectors: chain.selectors, disabled: chain.disabled, ...(chain.attempts === undefined ? {} : { attempts: chain.attempts }), ...(chain.onCut === undefined ? {} : { onCut: chain.onCut }) }))
            } })
            return
          }
          if (input === 'd') { run(`chain ${chain.id}`, () => setFleetChainDisabled(chain.id, !chain.disabled)); return }
          if (input === 'x') { ask(`Delete model group ${chain.id}? A built-in group returns to its shipped form.`, () => run(`delete ${chain.id}`, () => deleteFleetChain(chain.id))); return }
        }
        if (parts[0] === 'link') {
          const at = Number(parts[2])
          if (input === 'x') { ask(`Remove ${chain.links[at]?.provider}/${chain.links[at]?.model} from ${chain.id}?`, () => run(`remove ${chain.id}`, () => removeFleetChainLink(chain.id, at))); return }
          if (input === '[') { run(`move ${chain.id}`, () => moveFleetChainLink(chain.id, at, -1, chain)); return }
          if (input === ']') { run(`move ${chain.id}`, () => moveFleetChainLink(chain.id, at, 1, chain)); return }
        }
        if (parts[0] === 'selector') {
          const at = Number(parts[2])
          if (input === 'x') {
            if (chain.selectors.length === 1 && chain.links.length === 0) {
              setNotice({ text: `${chain.id} would have no members left; delete the group or add an explicit member first`, tone: 'warning' })
              return
            }
            ask(`Remove selector rule ${at + 1} from ${chain.id}?`, () => run(`remove selector ${chain.id}`, () => removeFleetChainSelector(chain.id, at, chain)))
            return
          }
        }
      }
    }
    if (page === 'presets') {
      const row = data?.authoring?.find(entry => `preset:${entry.id}` === selected?.id)
      if (row === undefined) return
      if (input === 'a') { beginCreatePreset((data?.authoring ?? []).find(entry => entry.builtIn)?.id ?? 'standard'); return }
      if (input === 'e') { beginEditPreset(row); return }
      if (input === 'd') { ask(`Delete user preset ${row.id}?`, () => run(`delete ${row.id}`, () => deleteAuthoringPreset(row.id))); return }
      return
    }
    if (page === 'fleet') {
      const row = fleetRows.find(entry => entry.id === selected?.id)
      if (row?.id.startsWith('seat:')) {
        const seatId = row.id.slice('seat:'.length)
        const seat = buildFleetCategories(fleet ?? { ...EMPTY_FLEET }).flatMap(category => category.seats).find(entry => entry.id === seatId)
        if (input === 's' && seat !== undefined) { run(`seat ${seat.id}`, () => setFleetSeatVisible(seat.id, !seat.seat, { label: seat.name, group: seat.group, ...(seat.persona === undefined ? {} : { persona: seat.persona }) })); return }
        if (input === 'e' && seat !== undefined) {
          setEditor({ title: `${seat.id} persona`, value: seat.persona ?? '', emptyLabel: 'blank clears persona', commit: (persona) => run(`persona ${seat.id}`, () => setFleetPersonaText(seat.id, persona, { label: seat.name, group: seat.group })) })
          return
        }
        if (input === 'R' && seat !== undefined) { run(`retire ${seat.id}`, () => setFleetRoleRetired(seat.id, !seat.retired, { label: seat.name, group: seat.group, ...(seat.persona === undefined ? {} : { persona: seat.persona }) })); return }
        const selection = personas[seatId]
        if (input === 'p' && selection !== null && selection !== undefined) {
          run(`favorite ${selection.model}`, () => toggleFleetFavorite(selection.provider, selection.model)); return
        }
        if (input === 'h' && selection !== null && selection !== undefined) {
          run(`hide ${selection.model}`, () => toggleFleetHidden(selection.provider, selection.model)); return
        }
      }
    }
  })

  if (providerDetail !== undefined) {
    return (
      <ProviderDetailPanel
        provider={providerDetail}
        onClose={() => { setProviderDetail(undefined); reload() }}
        onChanged={refreshSilently}
      />
    )
  }
  if (providerAdd) {
    return (
      <ProviderAddDialog
        rows={providerRows}
        {...(data?.providers === undefined ? { unavailable: data?.errors?.[0] ?? 'llm/listProviders did not answer' } : {})}
        onClose={() => setProviderAdd(false)}
        onCreated={() => { setProviderAdd(false); reload() }}
        onOpen={(provider) => { setProviderAdd(false); setProviderDetail(provider) }}
      />
    )
  }

  const pageIndex = Math.max(0, ADVANCED_HOST_SETTINGS_PAGES.findIndex(entry => entry.id === page))
  // Terminal lives at the end of the strip (it is a page, not a row): the
  // compact window below keeps the active page and its neighbours visible, so
  // Terminal can no longer disappear when the terminal narrows.
  const tabItems = [
    ...ADVANCED_HOST_SETTINGS_PAGES.map(entry => ({ id: entry.id, label: entry.label })),
    ...(onTerminal === undefined ? [] : [{ id: '__terminal', label: 'Terminal' }]),
  ]
  const tabCells = compactTabStrip(tabItems, pageIndex, columns)
  const tabs = (
    <>
      {tabCells.map(cell => cell.overflow !== undefined
        ? <Text key={cell.id} dimColor>{` ${cell.label} `}</Text>
        : cell.id === '__terminal'
          ? <Box key={cell.id} flexShrink={0} onClick={onTerminal}><Text dimColor>{' Terminal '}</Text></Box>
          : (
            <Box key={cell.id} flexShrink={0} onClick={() => navigate(cell.id as AdvancedHostSettingsPageId)}>
              <Text color={cell.active ? 'suggestion' : undefined} bold={cell.active}>{` ${cell.label} `}</Text>
            </Box>
          ))}
    </>
  )
  const tabPosition = ''

  const body = () => {
    if (helpOpen) return <KeyHelpOverlay title={pageTitle} page={page} hints={pageHints} />
    if (loading && data === undefined) return <Text dimColor>Loading Host settings…</Text>
    if (choice !== undefined) {
      const maxRows = Math.max(3, terminalRows - 8)
      const first = Math.max(0, Math.min(choiceIndex - Math.floor(maxRows / 2), Math.max(0, choice.options.length - maxRows)))
      return (
        <Box flexDirection="column">
          <Text color="suggestion" bold>{choice.title}</Text>
          {choice.hint === undefined ? null : <Text dimColor>{choice.hint}</Text>}
          {choice.options.slice(first, first + maxRows).map((option, offset) => {
            const at = first + offset
            const focused = at === choiceIndex
            return (
              <Box key={`${option.value}-${at}`} height={1} flexShrink={0} overflow="hidden">
                <Text color={focused ? 'suggestion' : undefined} bold={focused}>
                  {focused ? '❯ ' : '  '}{truncateWidth(`${option.label}${option.detail === undefined ? '' : ` — ${option.detail}`}`, Math.max(1, columns - 2))}
                </Text>
              </Box>
            )
          })}
        </Box>
      )
    }
    if (picker !== undefined) {
      const maxRows = Math.max(3, terminalRows - 8)
      const first = Math.max(0, Math.min(pickerClamped - Math.floor(maxRows / 2), Math.max(0, pickerVisible.length - maxRows)))
      const effortLabel = pickerEfforts.length === 0 ? 'no effort levels' : `effort ${picker.effort ?? 'model default'}`
      return (
        <Box flexDirection="column">
          <Text color="suggestion" bold>
            {picker.target.kind === 'seat' ? `Route for ${picker.target.id}` : picker.target.kind === 'new-chain' ? `First member for ${picker.target.id}` : `Add member to ${picker.target.id}`}
          </Text>
          <Text dimColor>
            {`/${picker.query === '' ? 'type to search' : picker.query}${picker.favoritesOnly ? ' · favorites only' : ''} · ${effortLabel} · ←/→ effort · Enter ${pickerFocus?.kind === 'header' ? 'expand' : 'select'} · Ctrl+F favorites · Esc`}
          </Text>
          {pickerVisible.slice(first, first + maxRows).map((row, offset) => {
            const at = first + offset
            const focused = at === pickerClamped
            const header = row.kind === 'header'
            const collapsed = row.id.startsWith('provider-header:') && !picker.expanded.has(row.id.slice('provider-header:'.length)) && picker.query.trim() === ''
            return (
              <Box key={row.id} height={1} flexShrink={0} overflow="hidden">
                <Text color={focused ? 'suggestion' : header ? 'subtle' : undefined} bold={focused || header}>
                  {focused ? '❯ ' : '  '}{truncateWidth(`${header ? (collapsed ? '▸ ' : '▾ ') : ''}${row.label}${row.detail === '' ? '' : ` — ${row.detail}`}`, Math.max(1, columns - 2))}
                </Text>
              </Box>
            )
          })}
          {fleet === undefined ? <Text color="error">model catalog unavailable from this Host</Text> : null}
        </Box>
      )
    }
    const pageErrors = (data?.errors ?? []).filter(error => !/updateCheck/u.test(error))
    if (data !== undefined && pageErrors.length > 0 && pageRows.length === 0) {
      return <Box flexDirection="column">{pageErrors.map(error => <Text key={error} color="error">{`not available from this Host: ${error}`}</Text>)}</Box>
    }
    if (pageRows.length === 0) {
      return <Text dimColor>{data === undefined ? 'Waiting for the Host…' : 'Nothing to show on this page.'}</Text>
    }
    const maxRows = Math.max(3, terminalRows - 7)
    const first = Math.max(0, Math.min(clamped - Math.floor(maxRows / 2), pageRows.length - maxRows))
    return (
      <Box flexDirection="column">
        {pageRows.slice(first, first + maxRows).map(row => (
          <Box key={row.id} height={1} flexShrink={0} overflow="hidden">
            <Text color={row.header === true ? 'subtle' : row.id === selected?.id ? 'suggestion' : row.tone} bold={row.header === true || row.id === selected?.id}>
              {row.header === true ? '  ' : row.id === selected?.id ? '❯ ' : '  '}
              {truncateWidth(`${row.label}${row.detail === undefined || row.detail === '' ? '' : ` — ${row.detail}`}`, Math.max(1, columns - 2))}
            </Text>
          </Box>
        ))}
      </Box>
    )
  }

  const pageHints: readonly KeyHint[] = (() => {
    switch (page) {
      case 'fleet':
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'route picker' },
          { keys: '?', label: 'keys' }, { keys: 'x', label: 'clear route' },
          { keys: 's', label: 'seat' }, { keys: 'e', label: 'persona' }, { keys: 'R', label: 'retire' },
          { keys: 'p', label: 'favorite' }, { keys: 'h', label: 'hide model' }, { keys: 'r', label: 'reload' },
          { keys: 'Tab', label: 'page' }, { keys: 'Esc', label: 'back' },
        ]
      case 'providers':
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'detail' },
          { keys: '?', label: 'keys' }, { keys: 'a', label: 'add provider' },
          { keys: 'k', label: 'key' }, { keys: 'u', label: 'unset key' }, { keys: 't', label: 'test' },
          { keys: 'n', label: 'name' }, { keys: 'p', label: 'protocol' }, { keys: 'b', label: 'base URL' },
          { keys: 'm', label: 'add model' }, { keys: 'd', label: 'remove' }, { keys: 'x', label: 'probe' },
          { keys: 'r', label: 'reload' }, { keys: 'Tab', label: 'page' }, { keys: 'Esc', label: 'back' },
        ]
      case 'model-groups':
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'a', label: 'new group' }, { keys: 'Enter', label: 'add member' },
          { keys: '?', label: 'keys' },
          { keys: 's', label: 'selector rule' }, { keys: 'e', label: 'label' }, { keys: 'd', label: 'disable' },
          { keys: 'x', label: 'delete / remove' }, { keys: '[ ]', label: 'reorder member' }, { keys: 'r', label: 'reload' },
          { keys: 'Tab', label: 'page' }, { keys: 'Esc', label: 'back' },
        ]
      case 'orchestration':
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'edit / toggle' },
          { keys: '?', label: 'keys' }, { keys: 'x', label: 'reset group' },
          { keys: 'r', label: 'reload' }, { keys: 'Tab', label: 'page' }, { keys: 'Esc', label: 'back' },
        ]
      case 'presets':
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'select' },
          { keys: '?', label: 'keys' }, { keys: 'a', label: 'create' },
          { keys: 'e', label: 'edit user preset' }, { keys: 'd', label: 'delete user preset' }, { keys: 'x', label: 'read declaration' },
          { keys: 'r', label: 'reload' }, { keys: 'Tab', label: 'page' }, { keys: 'Esc', label: 'back' },
        ]
      case 'mode':
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'switch mode' },
          { keys: '?', label: 'keys' }, { keys: 'Tab', label: 'page' },
          { keys: 'Esc', label: 'back' },
        ]
      default:
        return [
          { keys: '↑/↓', label: 'move' }, { keys: 'Enter', label: 'act' },
          { keys: '?', label: 'keys' }, { keys: 'x', label: 'second action' },
          { keys: 'r', label: 'reload' }, { keys: 'Tab', label: 'page' }, { keys: 'Esc', label: 'back' },
        ]
    }
  })()
  const pageTitle = ADVANCED_HOST_SETTINGS_PAGES.find(entry => entry.id === page)?.label ?? page
  const help = confirm !== undefined
    ? 'Enter/y confirm · Esc/n cancel'
    : choice !== undefined
      ? '↑/↓ choose · Enter select · Esc cancel'
      : editor !== undefined
      ? `Type ${editor.secret === true ? 'secret (masked)' : editor.title} · Enter save${editor.emptyLabel === undefined ? '' : ` · ${editor.emptyLabel}`} · Esc cancel`
      : picker !== undefined
        ? 'type search · ↑/↓ move · ←/→ effort · Enter select/expand · Ctrl+F favorites · Esc cancel'
        : fitKeyHints(pageHints, columns)

  return (
    <Box flexDirection="column" width={columns} height={terminalRows}>
      <Box height={1}>
        <Text bold>Host settings</Text>
        <Text dimColor>{` › ${page}`}</Text>
        <Box flexGrow={1} />
        {busy && <Text color="warning">saving </Text>}
      </Box>
      <Box height={1} flexShrink={0} overflow="hidden">{tabs}{tabPosition === '' ? null : <Text dimColor>{tabPosition}</Text>}</Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">{body()}</Box>
      <Box height={1} flexShrink={0}>
        {confirm !== undefined
          ? <Text color="warning">{`Confirm: ${confirm.text}`}</Text>
          : editor !== undefined
            ? <Text color="suggestion">{`${editor.title}: `}{editor.selectAll === true
                ? <Text inverse>{editor.secret === true ? '•'.repeat(Math.min(editor.value.length, 32)) : editor.value}</Text>
                : editor.secret === true ? '•'.repeat(Math.min(editor.value.length, 32)) : editor.value}█</Text>
            : <Text color={notice?.tone === 'error' ? 'error' : notice?.tone === 'success' ? 'success' : 'warning'}>
                {notice === undefined ? ' ' : notice.text}
              </Text>}
      </Box>
      <Divider bleed />
      <Box height={1}>
        <Text dimColor italic>{truncateWidth(help, Math.max(1, columns - 1))}</Text>
      </Box>
    </Box>
  )
}

/** Empty fleet fallback for the rare read before data lands (only used to look up a seat). */
const EMPTY_FLEET: FleetData = {
  view: undefined,
  roles: [],
  councils: [],
  personas: {},
  chains: [],
  favorites: [],
  hidden: {},
  catalog: { groups: [] },
}
