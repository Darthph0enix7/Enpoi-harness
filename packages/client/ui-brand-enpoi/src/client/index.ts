/** Enpoi Harness brand occupants, Watchtower UI slots, and operator tabs. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { EnpoiBrandMark, EnpoiBrandName } from './Brand.tsx'
import { installDocumentBrand } from './document-brand.ts'
import { en as brandEnpoiEn, zh as brandEnpoiZh, type BrandEnpoiKey } from './locales.ts'
import { WatchtowerView } from './WatchtowerView.tsx'
import {
  AgentModelsBody,
  type AgentModelsDirectoryFace,
  type AgentModelsInjected,
} from './AgentModelsBody.tsx'
import { CapabilitiesBody, CapabilitiesIcon, ensureCouncilsFresh, getCouncilRegistry, refreshCapabilities, refreshCouncils, setOpenSettingsHandler, subscribeCouncilRegistry } from './CapabilitiesBody.tsx'
import { setOpenSettingsSection } from './settings-nav.ts'
import {
  SubagentSessionsBody,
  type SubagentSessionsInjected,
} from './SubagentSessionsBody.tsx'
import { GitBody } from './GitBody.tsx'
import { FleetRoutingIcon, GitIcon, SubagentSessionsIcon } from './sidebar-icons.tsx'
import { TheMarkTaskCardAdapter } from './TheMarkTaskCardAdapter.tsx'
import { ContextRunsChip } from './ContextRunsChip.tsx'
import {
  de as contextRunsDe,
  en as contextRunsEn,
  es as contextRunsEs,
  fr as contextRunsFr,
  ja as contextRunsJa,
  pt as contextRunsPt,
  ru as contextRunsRu,
  zh as contextRunsZh,
  type ContextRunsKey,
} from './context-runs-locales.ts'
import { OrchestrationSettings } from './OrchestrationSettings.tsx'
import { ContextSettings } from './ContextSettings.tsx'
import { clearSummarizerRoute, getContextSettings, refreshContextSettings, setKeeperChain, setSummarizerRoute, subscribeContextSettings, type ContextSettingsView } from './context-store.ts'
import {
  de as contextDe,
  en as contextEn,
  es as contextEs,
  fr as contextFr,
  ja as contextJa,
  pt as contextPt,
  ru as contextRu,
  zh as contextZh,
  type ContextSettingsKey,
} from './context-locales.ts'
import {
  getCompactionPolicy,
  refreshCompactionPolicy,
  subscribeCompactionPolicy,
} from './compaction-policy.ts'
import { PermissionsSettings } from './PermissionsSettings.tsx'
import { DynamicSettings } from './dynamic/DynamicSettings.tsx'
import { JarvisSettings } from './JarvisSettings.tsx'
import { JarvisTabController, probeJarvis } from './jarvis-tab.ts'
import { de as jarvisDe, en as jarvisEn, es as jarvisEs, fr as jarvisFr, ja as jarvisJa, pt as jarvisPt, ru as jarvisRu, zh as jarvisZh, type JarvisLocaleKey } from './jarvis-locales.ts'
import { en as dynamicSkillsEn, zh as dynamicSkillsZh, type DynamicSkillsKey } from './dynamic/skills-locales.ts'
import { McpMountsChip } from './McpMountsChip.tsx'
import { en as mcpMountsEn, zh as mcpMountsZh, type McpMountsKey } from './mcp-mounts-locales.ts'
import { TerminalRegistry } from './terminal/registry.ts'
import type { TerminalInjected } from './terminal/contract.ts'
import type { TerminalRegistryState } from './terminal/registry.ts'
import { TerminalPanel } from './terminal/TerminalPanel.tsx'
import { BottomTerminalDock } from './terminal/BottomTerminalDock.tsx'
import { TerminalIcon } from './terminal/icons.tsx'
import { installTerminalDockToggle } from './terminal/dock-listener.ts'
import {
  AGENT_MODELS_ID,
  AGENT_MODELS_KIND,
  CAPABILITIES_ID,
  CAPABILITIES_KIND,
  GIT_ID,
  GIT_KIND,
  SUBAGENT_SESSIONS_ID,
  SUBAGENT_SESSIONS_KIND,
  TERMINAL_ID,
  TERMINAL_KIND,
} from './kinds.ts'
import {
  getPersonaAssignments,
  subscribePersonaAssignments,
  setPersonaAssignment,
  clearPersonaAssignment,
  refreshFromServer as refreshPersonaAssignments,
  type PersonaMap,
} from './persona-store.ts'
import { refreshFromServer as refreshOrchestrationParams, getOrchestrationParams, subscribeOrchestrationParams } from './params-store.ts'
import { refreshFromServer as refreshPermissionsView } from './permissions-model.ts'
import { refreshEffectiveRoles } from './role-effective.ts'
import {
  handleSettingsReconnect,
  installSettingsVisibilityListener,
  registerSettingsRefresh,
  requestSettingsRefresh,
  SETTINGS_MOUNT_STALE_MS,
} from './settings-refresh.ts'
import {
  getRoleRegistry,
  refreshFromServer as refreshRoleRegistry,
  subscribeRoleRegistry,
  type FleetCouncil,
  type RoleRegistryMap,
} from './role-registry.ts'

/** Required services: the UI slot registry, right-sidebar tab registry, model directory, sessions, locale, and Remote push. */
export const inject = ['slots', 'sidebarRightTabs', 'modelDirectories', 'sessions', 'locale', 'remote']

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Brand operator surfaces: right-sidebar tabs, Watchtower, settings sections, Dynamic panels, task cards. */
    brandEnpoi: BrandEnpoiKey
    /** Skills & tools panel CRUD copy (Dynamic section). */
    'settings.dynamicSkills': DynamicSkillsKey
    /** Session header MCP mounts chip copy. */
    mcpMounts: McpMountsKey
    /** Context System settings section copy (eight languages). */
    'settings.context': ContextSettingsKey
    /** Context runs list copy (eight languages). */
    contextRuns: ContextRunsKey
    /** Jarvis settings section copy (eight languages). */
    'settings.jarvis': JarvisLocaleKey
  }
}

/** Dictionary namespace owned by this plugin for its operator surfaces. */
const NS = 'brandEnpoi'

/**
 * Cell priority for The Mark's keyed `tool.call.toolview` entries. Lower than
 * the default 0 so the fork card shadows upstream ui-tool's DetailsRow on keys
 * both claim (`subagent`), without a same-priority registration clash.
 */
const MARKS_SHADOW_PRIORITY = -1

/** Session-less model directory: the global catalog mapped to the directory state shape. */
type CatalogDirectoryFace = Omit<AgentModelsDirectoryFace, 'available'> & { available: true }

/**
 * Build the catalog-backed model-directory face used when the tab's session
 * cannot supply one (addressed subagent). The derived store is read-only:
 * ModelSelect subscribes and reads it, while updates always route to an
 * explicit persona assignment.
 */
function createCatalogDirectoryFace(ctx: Context): CatalogDirectoryFace | null {
  const modelDirectories = ctx.get('modelDirectories')
  if (modelDirectories === undefined) return null
  const catalog = modelDirectories.catalog
  // uSES contract: getSnapshot must return the SAME reference until the fact
  // moves; derive once per catalog snapshot identity instead of per call.
  let derivedFrom: unknown
  let derived: ModelDirectoryState | undefined
  const directory = {
    subscribe: (fn: () => void) => catalog.store.subscribe(fn),
    getSnapshot: (): ModelDirectoryState => {
      const current = catalog.store.getSnapshot()
      if (derived === undefined || derivedFrom !== current) {
        derivedFrom = current
        derived = {
          current: current.value?.default ?? null,
          routable: null,
          groups: current.value?.groups ?? [],
          failures: current.value?.failures ?? [],
          pending: null,
          status: current.status === 'ready' ? 'ready' as const : current.status === 'error' ? 'error' as const : 'idle' as const,
          error: current.error,
        }
      }
      return derived
    },
  } as unknown as SnapshotStore<ModelDirectoryState>
  return {
    available: true,
    directory,
    load: () => { catalog.load().catch(() => { /* surfaced on the catalog store */ }) },
  }
}

/**
 * Resolve the Agent Models directory for the tab's session, falling back to
 * the global catalog when the id is empty, unknown, or an addressed subagent
 * (Agent-bound model RPCs stay out of that path).
 */
function resolveAgentModelsDirectory(
  ctx: Context,
  fallback: CatalogDirectoryFace | null,
  sessionId: string | undefined,
): AgentModelsDirectoryFace | null {
  const modelDirectories = ctx.get('modelDirectories')
  if (modelDirectories === undefined) return fallback
  const sessions = ctx.get('sessions')
  if (sessionId !== undefined && sessionId !== '' && sessions !== undefined
    && sessions.subagentAddress(sessionId as SessionId) === undefined) {
    try {
      const directory = modelDirectories.directoryFor(sessionId as SessionId)
      return {
        available: true,
        directory: directory.store,
        load: () => { directory.load().catch(() => { /* surfaced on the store */ }) },
      }
    } catch {
      // Unknown sessions (closed between list and render) use the catalog.
      return fallback
    }
  }
  return fallback
}

/**
 * Register brand marks, the Watchtower view tab, the four global operator
 * pages (Capabilities, Agent Models, Subagent Sessions, Git) with their
 * sidebar rail rows, the Orchestration settings section, and In-Chat Task
 * Cards.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const configForms = ctx.get('configForms') as { get?: (ns: string) => { getSnapshot: () => { value?: { stickProfile?: boolean } } } } | undefined
  const stick = configForms !== undefined && configForms.get !== undefined
    ? configForms.get('ui-settings-general').getSnapshot().value?.stickProfile === true
    : false
  // enpoi: cross-client live settings sync. A commit in the
  // enpoi-orchestration namespace by ANY open client, a transport reconnect,
  // or the tab becoming visible schedules one debounced fan-out; the stores
  // share a single coalesced settings.describe per burst, and each store
  // ignores server values for paths with a local write still in flight, so
  // optimistic edits are never clobbered.
  if (!stick) ctx.effect(() => {
    const unregister = [
      registerSettingsRefresh('persona', refreshPersonaAssignments),
      registerSettingsRefresh('params', refreshOrchestrationParams),
      registerSettingsRefresh('context', refreshContextSettings),
      registerSettingsRefresh('permissions', refreshPermissionsView),
      registerSettingsRefresh('roles', refreshRoleRegistry),
      registerSettingsRefresh('capabilities', refreshCapabilities),
      registerSettingsRefresh('councils', refreshCouncils),
      registerSettingsRefresh('effective-roles', refreshEffectiveRoles),
    ]
    // A push can be missed while the socket is down (a reconnected page keeps
    // its stale snapshot otherwise) or while the tab is backgrounded.
    const disposeReset = ctx.on('connection/reset', () => { handleSettingsReconnect() })
    const disposeVisibility = installSettingsVisibilityListener()
    const disposeUpdates = ctx.remote.$on('settings/document-updated', (ns) => {
      if (ns === 'enpoi-orchestration' || ns === 'context.embeddings' || ns === 'context.recall') requestSettingsRefresh()
    })
    return () => {
      for (const dispose of unregister) dispose()
      disposeReset()
      disposeVisibility()
      disposeUpdates()
    }
  }, 'enpoi: settings refresh triggers')

  // 1. Tab identity: the merged shell owns the title and icon links now, so
  // keep the fork product title and monogram applied through later writes.
  ctx.effect(() => installDocumentBrand(), 'enpoi: document title and favicon')

  // The package's operator-surface dictionaries; the registration-time labels
  // below and every `locale:` entry seat share one bound translate.
  ctx.effect(() => ctx.locale.register(NS, { zh: brandEnpoiZh, en: brandEnpoiEn }), 'enpoi: brand operator dictionaries')
  ctx.effect(() => ctx.locale.register('settings.context', {
    zh: contextZh,
    en: contextEn,
    ja: contextJa,
    es: contextEs,
    fr: contextFr,
    de: contextDe,
    ru: contextRu,
    pt: contextPt,
  }), 'enpoi: context settings dictionaries')
  const t: TranslateNS<typeof NS> = ctx.locale.bind(NS)
  const contextT = ctx.locale.bind('settings.context')
  ctx.effect(() => ctx.locale.register('settings.jarvis', {
    zh: jarvisZh,
    en: jarvisEn,
    ja: jarvisJa,
    es: jarvisEs,
    fr: jarvisFr,
    de: jarvisDe,
    ru: jarvisRu,
    pt: jarvisPt,
  }), 'enpoi: jarvis settings dictionaries')

  // 2e. Jarvis settings tab: contributed through the settings.section slot
  // seam and present only while the enpoi-jarvis host plugin is enabled
  // (probe enpoiJarvis.status; enable/disable appears without a reload).
  if (!stick) ctx.effect(() => {
    const controller = new JarvisTabController({
      probe: probeJarvis,
      register: () => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'jarvis',
        order: 23,
        label: () => t('tabJarvis'),
        locale: 'settings.jarvis',
      }, JarvisSettings)),
    })
    const stop = controller.start()
    const offDocument = ctx.remote.$on('settings/document-updated', (ns) => {
      if (ns === 'jarvis' || ns === 'enpoi-jarvis') void controller.sync()
    })
    const offReset = ctx.on('connection/reset', () => { void controller.sync() })
    return () => {
      stop()
      offDocument()
      offReset()
    }
  }, 'enpoi: jarvis settings tab')

  // 1b. Brand marks in sidebar & conversation hero
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', () =>
      ctx.slots.inject('conversation.hero.brand.mark', function* () {
        yield ctx.slots.register({ name: 'sidebar.brand.mark' }, EnpoiBrandMark)
        yield ctx.slots.register({ name: 'sidebar.brand.name', locale: NS }, EnpoiBrandName)
        yield ctx.slots.register({ name: 'conversation.hero.brand.mark' }, EnpoiBrandMark)
      })))

  // 2. Watchtower Full-Canvas View Tab (`[Chat]` `[Trajectory]` `[Watchtower]`)
  if (!stick) ctx.slots.inject('conversation.view', () => {
    const sessions = ctx.get('sessions')
    // Waiting on the declaration: contribute nothing until the services exist.
    if (sessions === undefined) return function* () {}
    return ctx.slots.register({
      name: 'conversation.view',
      id: 'watchtower',
      order: 30,
      label: () => t('tabWatchtower'),
      locale: NS,
    }, WatchtowerView)
  })

  // 2b. Orchestration parameters settings section (doc 38). The effective
  // compaction-policy readout mirrors the backend derivation for the selected
  // summariser route, refreshed from the params/persona stores and the model
  // catalog (its context window is the derivation's input).
  if (!stick) ctx.effect(() => {
    const catalogStore = ctx.get('modelDirectories')?.catalog.store
    const recompute = (): void => {
      const catalog = catalogStore?.getSnapshot().value ?? undefined
      refreshCompactionPolicy(
        getOrchestrationParams().compaction,
        getPersonaAssignments()['compaction'] ?? null,
        catalog?.default ?? null,
        catalog,
        t,
      )
    }
    recompute()
    const disposers = [
      subscribeOrchestrationParams(recompute),
      subscribePersonaAssignments(recompute),
      catalogStore?.subscribe(recompute) ?? (() => {}),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'enpoi: compaction policy readout')
  if (!stick) ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'orchestration',
    order: 20,
    label: () => t('tabOrchestration'),
    locale: NS,
  }, OrchestrationSettings))

  // 2c-bis. Context System settings section: the engine switch and its editable
  // soft limit, the Keeper and summariser model pickers (the same full picker as
  // the composer), embeddings, memory and board, plus a collapsed Advanced card
  // holding the moved orchestration groups. Every control writes the same fenced
  // settings leaves the host resolves per model step.
  if (!stick) ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'context',
    order: 18,
    label: () => contextT('nav'),
    locale: 'settings.context',
    inject: () => {
      const face = createCatalogDirectoryFace(ctx)
      return {
        modelT: ctx.locale.bind('model'),
        directory: face,
        hooks: {
          compactionPolicy: {
            getSnapshot: getCompactionPolicy,
            subscribe: subscribeCompactionPolicy,
          },
          catalog: {
            getSnapshot: () => ctx.get('modelDirectories')?.catalog.store.getSnapshot().value ?? undefined,
            subscribe: (listener: () => void) => ctx.get('modelDirectories')?.catalog.store.subscribe(listener) ?? (() => {}),
          },
        },
        loadPolicyModels: () => {
          ctx.get('modelDirectories')?.catalog.load().catch(() => { /* surfaced on the catalog store */ })
        },
      }
    },
  }, ContextSettings))

  // 2d. Dynamic entities settings section (doc 59): roles, councils, MCPs,
  // skills/tools, and the prompts behind them. The Skills & tools panel owns
  // skill CRUD over the profile's fenced /sidebar/fsops skills.* routes; its
  // dialog copy rides this section's locale namespace.
  if (!stick) ctx.effect(() => ctx.locale.register('settings.dynamicSkills', { zh: dynamicSkillsZh, en: dynamicSkillsEn }), 'enpoi: dynamic skills dictionaries')

  // 2f. Session header: the MCP mounts chip (on-demand mounting visibility).
  // The mounted set is the durable `mcpMounts` session projection; the popover
  // lists the live rows and closes each server through the capabilities remote.
  if (!stick) ctx.effect(() => ctx.locale.register('mcpMounts', { zh: mcpMountsZh, en: mcpMountsEn }), 'enpoi: mcp mounts dictionaries')
  if (!stick) ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'mcp-mounts',
    order: -9,
    locale: 'mcpMounts',
  }, McpMountsChip))

  // 2g. Session header: the context-runs dropdown (compaction/fold transcript).
  if (!stick) ctx.effect(() => ctx.locale.register('contextRuns', {
    en: contextRunsEn,
    zh: contextRunsZh,
    ja: contextRunsJa,
    es: contextRunsEs,
    fr: contextRunsFr,
    de: contextRunsDe,
    ru: contextRunsRu,
    pt: contextRunsPt,
  }), 'enpoi: context runs dictionaries')
  const contextRunsT = ctx.locale.bind('contextRuns')
  if (!stick) ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'context-runs',
    order: -8,
    inject: () => ({ t: contextRunsT }),
  }, ContextRunsChip))
  if (!stick) ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'dynamic',
    order: 22,
    label: () => t('tabDynamic'),
    locale: NS,
    inject: () => ({ skillsT: ctx.locale.bind('settings.dynamicSkills') }),
  }, DynamicSettings))

  // 2c. Permission policy settings section (doc 55)
  if (!stick) ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'permissions',
    order: 21,
    label: () => t('tabPermissions'),
    locale: NS,
  }, PermissionsSettings))

  // 3. Global operator tabs: right-Sidebar tab types (guide-discoverable) with
  // their bodies under the same implementation id.
  if (!stick) ctx.effect(() => ctx.sidebarRightTabs.register({
    id: CAPABILITIES_ID,
    kind: CAPABILITIES_KIND,
    priority: 'extension',
    title: () => t('tabCapabilities'),
    guide: [{
      id: CAPABILITIES_KIND,
      order: 55,
      title: () => t('tabCapabilities'),
      description: () => t('guideCapabilities'),
      icon: CapabilitiesIcon,
    }],
  }), 'enpoi: capabilities tab type')
  if (!stick) ctx.effect(() => ctx.sidebarRightTabs.register({
    id: AGENT_MODELS_ID,
    kind: AGENT_MODELS_KIND,
    priority: 'extension',
    title: () => t('tabAgentModels'),
    guide: [{
      id: AGENT_MODELS_KIND,
      order: 56,
      title: () => t('tabAgentModels'),
      description: () => t('guideAgentModels'),
      icon: FleetRoutingIcon,
    }],
  }), 'enpoi: agent-models tab type')
  if (!stick) ctx.effect(() => ctx.sidebarRightTabs.register({
    id: SUBAGENT_SESSIONS_ID,
    kind: SUBAGENT_SESSIONS_KIND,
    priority: 'extension',
    title: () => t('tabSubagentSessions'),
    guide: [{
      id: SUBAGENT_SESSIONS_KIND,
      order: 57,
      title: () => t('tabSubagentSessions'),
      description: () => t('guideSubagentSessions'),
      icon: SubagentSessionsIcon,
    }],
  }), 'enpoi: subagent-sessions tab type')
  if (!stick) ctx.effect(() => ctx.sidebarRightTabs.register({
    id: GIT_ID,
    kind: GIT_KIND,
    priority: 'extension',
    title: () => t('tabGit'),
    guide: [{
      id: GIT_KIND,
      order: 58,
      title: () => t('tabGit'),
      description: () => t('guideGit'),
      icon: GitIcon,
    }],
  }), 'enpoi: git tab type')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TERMINAL_ID,
    kind: TERMINAL_KIND,
    priority: 'extension',
    title: () => t('tabTerminal'),
    guide: [{
      id: TERMINAL_KIND,
      order: 59,
      title: () => t('tabTerminal'),
      description: () => t('guideTerminal'),
      icon: TerminalIcon,
    }],
  }), 'enpoi: terminal tab type')

  // enpoi: the browser terminal registry — one PTY per terminal, shared by the
  // right sidebar's terminal page and the bottom dock (each surface keeps its
  // own tabs; the same registry and transport back both). The registry never
  // imports the emulator, so sessions connect before the first terminal view
  // (and its deferred xterm chunk) is requested.
  const terminals = new TerminalRegistry()
  ctx.effect(() => () => { terminals.dispose() }, 'enpoi: terminal teardown')
  const terminalInjected = (): TerminalInjected => ({
    hooks: {
      terminals: {
        getSnapshot: (): TerminalRegistryState => terminals.state.getSnapshot(),
        subscribe: (listener: () => void) => terminals.state.subscribe(listener),
      } satisfies HostObservable<TerminalRegistryState>,
    },
    openTerminal: (sessionId, place, cwd) => { terminals.open(sessionId, place, cwd) },
    closeTerminal: (sessionId, id) => { terminals.close(sessionId, id) },
    activateTerminal: (sessionId, place, id) => { terminals.activate(sessionId, place, id) },
    writeTerminal: (sessionId, id, data) => { terminals.write(sessionId, id, data) },
    resizeTerminal: (sessionId, id, cols, rows) => { terminals.resize(sessionId, id, cols, rows) },
    subscribeTerminal: (sessionId, id, listener) => terminals.subscribe(sessionId, id, listener),
    readTerminal: (sessionId, id) => terminals.read(sessionId, id),
    toggleTerminalDock: () => { terminals.toggleDock() },
    setTerminalDockHeight: (px) => { terminals.setDockHeight(px) },
  })

  // enpoi: global toggle listener so the rail button and shortcuts work from anywhere on boot
  ctx.effect(() => installTerminalDockToggle(() => { terminals.toggleDock() }), 'enpoi: terminal dock toggle')

  // The drawer's Settings links resolve the shell's service lazily (the click
  // happens long after both plugins are up; either load order is fine).
  ctx.effect(() => {
    const openSection = (id: string): void => {
      const settingsUi = ctx.get('settingsUi') as { openSection?: (id: string) => void } | undefined
      settingsUi?.openSection?.(id)
    }
    setOpenSettingsHandler(openSection)
    setOpenSettingsSection(openSection)
    return () => {
      setOpenSettingsHandler(null)
      setOpenSettingsSection(null)
    }
  }, 'enpoi: settings-ui opener')

  const fallbackDirectory = createCatalogDirectoryFace(ctx)
  ctx.slots.inject('sidebar.right.pane.tab', function* () {
    if (!stick) yield ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: CAPABILITIES_ID,
      locale: NS,
    }, CapabilitiesBody)
    if (!stick) yield ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: AGENT_MODELS_ID,
      locale: NS,
      inject: (): AgentModelsInjected => ({
        hooks: {
          personaAssignments: {
            getSnapshot: getPersonaAssignments,
            subscribe: subscribePersonaAssignments,
          } satisfies HostObservable<PersonaMap>,
          roleRegistry: {
            getSnapshot: getRoleRegistry,
            subscribe: subscribeRoleRegistry,
          } satisfies HostObservable<RoleRegistryMap>,
          councilRegistry: {
            getSnapshot: getCouncilRegistry,
            subscribe: subscribeCouncilRegistry,
          } satisfies HostObservable<readonly FleetCouncil[]>,
          contextSettings: {
            getSnapshot: getContextSettings,
            subscribe: subscribeContextSettings,
          } satisfies HostObservable<ContextSettingsView>,
        },
        assignKeeper: (chain) => { setKeeperChain(chain) },
        assignSummarizer: (route) => { setSummarizerRoute(route) },
        clearSummarizer: () => { clearSummarizerRoute() },
        resolveDirectory: sessionId => resolveAgentModelsDirectory(ctx, fallbackDirectory, sessionId),
        ensureCouncils: () => { ensureCouncilsFresh(SETTINGS_MOUNT_STALE_MS) },
        assignPersona: (personaId, selection) => { void setPersonaAssignment(personaId, selection) },
        clearPersona: (personaId) => { void clearPersonaAssignment(personaId) },
        // The embedded picker renders in the shared `model` namespace, so its
        // Groups title and "n models" rows resolve instead of echoing raw keys.
        modelT: ctx.locale.bind('model'),
      }),
    }, AgentModelsBody)
    if (!stick) yield ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: SUBAGENT_SESSIONS_ID,
      locale: NS,
      inject: (): SubagentSessionsInjected => {
        const uiWorkspace = ctx.get('uiWorkspace')
        const sessions = ctx.get('sessions')
        return {
          hooks: {
            roleRegistry: {
              getSnapshot: getRoleRegistry,
              subscribe: subscribeRoleRegistry,
            } satisfies HostObservable<RoleRegistryMap>,
          },
          openSession: (id) => { uiWorkspace?.openSession(id) },
          // Children carry a durable parent address: a plain session address is
          // refused by the host for subagent-origin Sessions, so the panel opens
          // them through the catalog-derived subagent address instead (the
          // workspace navigation accepts either).
          openChild: (address) => { uiWorkspace?.openSession(address) },
          refreshSessions: async () => { await sessions?.refresh() },
        }
      },
    }, SubagentSessionsBody)
    if (!stick) yield ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: GIT_ID,
      locale: NS,
    }, GitBody)
    yield ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: TERMINAL_ID,
      locale: NS,
      inject: terminalInjected,
    }, TerminalPanel)
  })

  // enpoi: the bottom terminal dock (frame overlay). The dock hosts only
  // terminals; its tabs are its own terminals. The rail's bottom-panel control
  // in ui-sidebar-right is the one toggle; the conversation header carries none.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'enpoi-bottom-terminal',
    order: 10,
    locale: NS,
    inject: terminalInjected,
  }, BottomTerminalDock))

  // 4. In-Chat Task Cards (The Mark) for subagent dispatches, Oracle reviews, and Council debates.
  // Keyed toolview entries shadow at a lower priority (ui-slots register: the
  // lowest live entry renders; a second entry at the same priority throws at
  // load). Upstream ui-tool claims `subagent` with its DetailsRow at priority 0,
  // so the fork card registers at MARKS_SHADOW_PRIORITY to deterministically win
  // that key — and never collides if upstream later claims any of the others.
  ctx.slots.inject('tool.call.toolview', function* () {
    const uiWorkspace = ctx.get('uiWorkspace')
    const openSession = (id: SessionId) => {
      uiWorkspace?.openSession(id)
    }
    for (const key of ['subagent', 'dispatch_task', 'task', 'oracle_review', 'roundtable', 'chorus']) {
      yield ctx.slots.register({
        name: 'tool.call.toolview',
        key,
        priority: MARKS_SHADOW_PRIORITY,
        locale: NS,
        inject: () => ({ openSession }),
      }, TheMarkTaskCardAdapter)
    }
  })
}
