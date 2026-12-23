/**
 * Agent Models — the global per-persona model assignment tab body
 * (`sidebar.right.pane.tab` key `enpoi-agent-models`, kind `agent-models`).
 *
 * Restored to where the original Enpoi sidebar hosted it: a first-class right
 * Sidebar tab beside Files/Terminal, not a main-column page. Persona
 * assignments persist to `enpoi-orchestration.personas` in settings.yaml and
 * apply to every session. Seats are built from the settings-backed role
 * registry (`enpoi-orchestration.roles`), the live council registry
 * (`enpoiCouncil.list`, one group per council under its own label), and every
 * persona-assigned id neither claims, so the fleet grows and shrinks with the
 * operator's roles and councils. The keeper seat shows its exact built-in
 * default ("built-in default: kilo/baidu/ernie-5.5-flash-preview:free") instead of "Inherit" — the
 * keeper has no parent turn to inherit from; the compaction seat is always
 * rendered (a designated seat) and inherits the session model by default,
 * because any other summariser breaks the prompt-prefix cache and pays full
 * input price for the region. Every row has an explicit state — assigned,
 * inherit, or built-in default — and a clear changes only that seat's state,
 * never which rows render.
 *
 * The tab's own `sessionId` addresses the model directory; the injected face
 * carries the persona assignment hook plus the assignment callbacks, and the
 * footer links to the Capabilities tab through the tab's own `openTab` action.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { DisclosureRow } from '@deepseek-ai/dsh-client-ui-primitives'
import { ModelSelect, ensureModelGroups, getModelGroupsSnapshot, subscribeModelGroups, type ModelSelectOverride, type ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { PersonaMap } from './persona-store.ts'
import { buildFleetCategories, fleetSeatState, KEEPER_DEFAULT_ROUTE, type FleetCouncil, type RoleRegistryMap } from './role-registry.ts'
import type { ContextModelRoute, ContextSettingsView } from './context-store.ts'
import { ensureSettingsFresh, SETTINGS_MOUNT_STALE_MS } from './settings-refresh.ts'
import { CAPABILITIES_KIND } from './kinds.ts'
import css from './AgentModelsBody.module.css'

/** Micro monochrome icon (10px, stroke currentColor). */
function MicroIcon({ d, size = 10 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  )
}

/** One resolved model picker face: a live directory plus its load trigger. */
export interface AgentModelsDirectoryFace {
  available: boolean
  directory: SnapshotStore<ModelDirectoryState>
  load: () => void
}

/** Injected business face of the Agent Models tab (built in apply from ctx). */
export interface AgentModelsInjected {
  /**
   * The live persona assignment cache as a bound `usePersonaAssignments` hook,
   * the settings-backed role registry as `useRoleRegistry`, and the live
   * council registry (`enpoiCouncil.list`) as `useCouncilRegistry`.
   */
  hooks: {
    personaAssignments: HostObservable<PersonaMap>
    roleRegistry: HostObservable<RoleRegistryMap>
    councilRegistry: HostObservable<readonly FleetCouncil[]>
    /** Canonical Context System settings (Keeper chain and summariser seat). */
    contextSettings: HostObservable<ContextSettingsView>
  }
  /**
   * Resolve the model directory for the tab's session (catalog fallback when
   * the session is an addressed subagent).
   * @param sessionId - the tab's session id.
   * @returns the stable directory face, or null when model data is unavailable.
   */
  resolveDirectory: (sessionId: string | undefined) => AgentModelsDirectoryFace | null
  /** Read the council registry when its cache is missing or older than the mount window. */
  ensureCouncils: () => void
  /** Assign an explicit model to a persona globally. */
  assignPersona: (personaId: string, selection: ModelSelection) => void
  /**
   * Set the canonical Keeper route (`parameters.context.keeper.chain`), the
   * same leaf Settings → Context writes. A group id or `provider/model` pair.
   */
  assignKeeper: (chain: string) => void
  /**
   * Set the canonical summariser seat (`personas.compaction`), the same leaf
   * Settings → Context writes, so both surfaces read and write one store.
   */
  assignSummarizer: (route: ContextModelRoute) => void
  /** Clear the summariser seat so it inherits the session model again. */
  clearSummarizer: () => void
  /** Clear an explicit assignment, reverting the persona to its fallback route. */
  clearPersona: (personaId: string) => void
  /** Translator bound to the shared model namespace, for the embedded picker's chrome. */
  modelT: TranslateNS<'model'>
}

export type AgentModelsBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsLocale<'brandEnpoi'>
  & InjectFace<AgentModelsInjected>

export function AgentModelsBody({
  sessionId,
  useTabInfo,
  usePersonaAssignments,
  useRoleRegistry,
  useCouncilRegistry,
  useContextSettings,
  resolveDirectory,
  ensureCouncils,
  assignPersona,
  assignKeeper,
  assignSummarizer,
  clearSummarizer,
  clearPersona,
  modelT,
  t,
}: AgentModelsBodyProps) {
  const { tab } = useTabInfo()
  const assignments = usePersonaAssignments(snapshot => snapshot)
  const registry = useRoleRegistry(snapshot => snapshot)
  const councils = useCouncilRegistry(snapshot => snapshot)
  const context = useContextSettings(snapshot => snapshot)
  const groups = useSyncExternalStore(subscribeModelGroups, getModelGroupsSnapshot)
  // A bare group id only resolves to a route once the registry has loaded; until
  // then show a neutral placeholder instead of the raw chain id (e.g. "free").
  const [groupsReady, setGroupsReady] = useState(false)

  // Seats come from the role registry plus the live council registry: each
  // council renders its own seats under its own label, arbiters share their
  // group, and persona-assigned ids neither registry claims keep rows.
  const [helpOpen, setHelpOpen] = useState(false)
  const categories = useMemo(
    () => buildFleetCategories(registry, Object.keys(assignments), councils, t),
    [registry, assignments, councils, t],
  )
  const totalSeats = useMemo(
    () => categories.reduce((count, category) => count + category.seats.length, 0),
    [categories],
  )

  const face = useMemo(
    () => resolveDirectory(typeof sessionId === 'string' ? sessionId : undefined),
    [resolveDirectory, sessionId],
  )

  // Prime the model directory once per resolved face.
  useEffect(() => {
    if (face !== null && face.available) face.load()
  }, [face])

  // A mount can be the first look after a missed push (reconnect, backgrounded
  // tab): re-read the shared settings cache when it aged past the window, and
  // the council registry under the same mount-staleness rule (it has its own
  // RPC and is re-read on the same pushes/reconnects through the store path).
  useEffect(() => {
    ensureSettingsFresh(SETTINGS_MOUNT_STALE_MS)
    ensureCouncils()
    void ensureModelGroups().then(() => { setGroupsReady(true) }).catch(() => { setGroupsReady(true) })
  }, [ensureCouncils])

  // The Keeper and summariser seats read the same canonical settings Settings →
  // Context writes, resolved through the shared model-group registry when the
  // stored value is a group id.
  const resolveRoute = (chain: string, groupsNow: typeof groups): ContextModelRoute | null => {
    const group = groupsNow.find(candidate => candidate.id === chain)
    if (group !== undefined && group.members[0] !== undefined) {
      return { provider: group.members[0].provider, model: group.members[0].model, chain }
    }
    const slash = chain.indexOf('/')
    if (slash > 0 && slash < chain.length - 1) {
      return { provider: chain.slice(0, slash), model: chain.slice(slash + 1) }
    }
    return null
  }
  const keeperCurrent = useMemo<ContextModelRoute | null>(
    () => resolveRoute(context.keeperChain, groups),
    [context.keeperChain, groups],
  )
  // The summariser's canonical store is `personas.compaction`, surfaced on the
  // Context settings view. Resolve its group head the same way as the Keeper so
  // a group id renders the route both surfaces show.
  const summarizerCurrent = useMemo<ContextModelRoute | null>(() => {
    const stored = context.summarizer
    if (stored === null) return null
    if (stored.chain !== undefined && stored.chain !== '') {
      return resolveRoute(stored.chain, groups) ?? stored
    }
    return stored
  }, [context.summarizer, groups])
  const keeperDefaultLabel = groups.find(group => group.id === context.keeperChain)?.label
    ?? context.keeperChain
  const keeperPending = context.keeperChain.length > 0
    && !context.keeperChain.includes('/')
    && keeperCurrent === null
    && !groupsReady
  const summarizerPending = context.summarizer !== null
    && context.summarizer.chain !== undefined
    && !context.summarizer.chain.includes('/')
    && summarizerCurrent === null
    && !groupsReady

  return (
    <div className={css.container}>
      <header className={css.head}>
        <span className={css.headTitle}>{t('agentFleetRouting')}</span>
        <span className={css.headCount}>{t('agentSeatCount', { count: totalSeats })}</span>
        <p className={css.headHint}>{t('agentFleetHint')}</p>
      </header>
      <div className={css.groups}>
        {categories.map(category => (
          <div key={category.key} className={css.group}>
            <div className={css.groupTitle}>{category.title}</div>
            <div className={css.rows}>
              {category.seats.map((seat) => {
                // The Keeper and the summariser have no parent turn and their
                // canonical stores are the Context settings leaves (the
                // summariser at personas.compaction), never panel-local state:
                // read and write those one sources so Settings → Context and
                // this panel always agree.
                const keeper = seat.id === 'keeper'
                const summarizer = seat.id === 'compaction'
                const assigned = keeper
                  ? keeperCurrent
                  : summarizer
                    ? summarizerCurrent
                    : assignments[seat.id] ?? null
                const state = keeper
                  ? (assigned !== null ? 'assigned' : 'builtin-default')
                  : summarizer
                    ? (assigned !== null ? 'assigned' : 'inherit')
                    : fleetSeatState(assigned, seat)
                const isExplicitlyAssigned = state === 'assigned' && assigned !== null
                const stateLabel = isExplicitlyAssigned
                  ? `${assigned.provider}/${assigned.model}`
                  : keeper
                    ? keeperPending
                      ? t('agentResolving')
                      : keeperDefaultLabel || (seat.defaultLabel ?? t('agentInherit'))
                    : summarizer
                      ? summarizerPending
                        ? t('agentResolving')
                        : seat.defaultLabel ?? t('agentInherit')
                      : seat.defaultLabel ?? t('agentInherit')
                const stateHint = isExplicitlyAssigned
                  ? t('agentAssigned', { name: stateLabel })
                  : seat.defaultHint !== undefined
                    ? t('agentStateWithHint', { state: stateLabel, hint: seat.defaultHint })
                    : stateLabel
                const placeholder = isExplicitlyAssigned
                  ? `${assigned.provider}/${assigned.model}`
                  : keeper
                    ? (keeperPending ? t('agentResolving') : (keeperDefaultLabel || seat.defaultLabel)) ?? t('agentInherit')
                    : summarizer
                      ? (summarizerPending ? t('agentResolving') : seat.defaultLabel) ?? t('agentInherit')
                      : seat.defaultLabel ?? t('agentInherit')
                const override: ModelSelectOverride = {
                  current: isExplicitlyAssigned ? assigned : null,
                  placeholder,
                  select: (selection) => {
                    if (keeper) {
                      assignKeeper(selection.chain ?? `${selection.provider}/${selection.model}`)
                    } else if (summarizer) {
                      assignSummarizer({
                        provider: selection.provider,
                        model: selection.model,
                        ...(selection.chain === undefined ? {} : { chain: selection.chain }),
                      })
                    } else {
                      assignPersona(seat.id, selection)
                    }
                    return Promise.resolve(true)
                  },
                }
                const clear = summarizer ? clearSummarizer : () => { clearPersona(seat.id) }
                return (
                  <div key={seat.id} className={css.row} title={`${seat.name} — ${stateHint}`}>
                    <span className={css.icon}><MicroIcon d={seat.icon} size={11} /></span>
                    <span className={css.name}>{seat.name}</span>
                    <div className={css.controls}>
                      {isExplicitlyAssigned && !keeper && (
                        <button
                          type="button"
                          className={css.unassignBtn}
                          onClick={clear}
                          title={t('agentResetTitle', { name: seat.name, label: seat.defaultLabel ?? t('agentInherit') })}
                        >
                          <MicroIcon d="M4 8a4 4 0 118 0A4 4 0 014 8zm1 0h6" size={10} />
                        </button>
                      )}
                      {face !== null ? (
                        <ModelSelect
                          locked={false}
                          available={face.available}
                          directory={face.directory}
                          load={() => {}}
                          select={() => Promise.resolve(true)}
                          compact
                          override={override}
                          t={modelT}
                        />
                      ) : (
                        <span className={css.noDir}>{t('agentNoSession')}</span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
      <footer className={css.foot}>
        <span>{t('agentFootHint', { route: KEEPER_DEFAULT_ROUTE })}</span>
        <button
          type="button"
          className={css.footLink}
          onClick={() => { tab.actions.openTab(CAPABILITIES_KIND) }}
        >
          {t('agentCapabilities')}
        </button>
      </footer>
      <DisclosureRow
        icon={<MicroIcon d="M8 2v12M2 8h12" size={11} />}
        title={t('agentHelpTitle')}
        open={helpOpen}
        expandable
        expandOnRowClick
        onToggle={() => { setHelpOpen(value => !value) }}
        className={css.footHelp}
        titleClassName={css.footHelpTitle}
      >
        <div className={css.footHelpBody}>{t('agentFootHintFull', { route: KEEPER_DEFAULT_ROUTE })}</div>
      </DisclosureRow>
    </div>
  )
}
