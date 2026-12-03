/**
 * Model selection plugin, browser half — TWO entries over ONE per-session
 * directory owned by ModelDirectoryResolver (`ctx.modelDirectories`). The /model popupSelect
 * contribution and the composer's named `conversation.input.model` seat share
 * one Host-generation `session/modelCatalog` catalog, combine it with the Session's
 * durable model-selection projection, and submit through `session.selectModel`.
 * A switch made in either entry is what the other shows next. Failures
 * ride each entry's own retry surface (popup shell error/retry; seat menu
 * inline error) without forking the state. Addressed subagent sessions expose
 * neither entry because those Agent-bound RPCs would activate persisted
 * history outside the direct-parent continuation path.
 */
// Type-only: the carrier types, the forwarded Host-event face and the ctx.remote merge.
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { CommandUiContract, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
// Type-only: pulls the ui-conversation SlotMap merge (the input.model seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ModelDirectoryState } from './directory.ts'
import { ModelDirectoryResolver } from './service.ts'
import { refreshCatalogVisibility } from './catalog-visibility.ts'
import { mountPickerPreferences } from './model-picker-store.ts'
import type { ModelSelectInjected } from './slots.ts'
import { ModelSelect } from './ModelSelect.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type ModelKey } from './locales.ts'
import { orderModelProviders } from './provider-order.ts'

export { ModelDirectory } from './directory.ts'
export type { ModelDirectoryState } from './directory.ts'
export { ModelDirectoryResolver } from './service.ts'
export type { ModelLabelOwner, ModelSelectInjected } from './slots.ts'
export type { ModelKey } from './locales.ts'
// Globally shared picker surface (Enpoi: one picker everywhere — composer seat
// and Watchtower persona rows — same directory, favorites, and visibility).
export { ModelSelect } from './ModelSelect.tsx'
export type { ModelSelectOverride } from './ModelSelect.tsx'
// Model groups: one registry fed by the host's resolved-group artifact
// (`modelChains.resolved`); the Providers editor and every seat read it here.
export {
  MODEL_GROUPS_ARTIFACT_KEY, MODEL_GROUPS_CHANGED_EVENT, MODEL_GROUPS_STORAGE_KEY,
  assignableModelGroups, ensureModelGroups, getModelGroups, getModelGroupsSnapshot,
  modelGroupById, parseModelGroup, parseModelGroupList, parseModelGroups, parseResolvedModelGroup,
  pickerModelGroups, refreshModelGroups, subscribeModelGroups,
} from './model-groups.ts'
export type {
  ModelGroup, ModelGroupLink, ModelGroupSelector, ModelGroupSelectorMatch,
} from './model-groups.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The model selection surfaces' copy (/model popup + composer seat). */
    model: ModelKey
  }
}

/** One selectable row's id: an opaque row key (resolved by lookup, never parsed). */
function rowId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`
}

/** Flatten the directory into popup rows; failure rows are listed for visibility but never selectable. */
function optionsOf(directory: ModelDirectoryState, t: TranslateNS<'model'>): SelectOption[] {
  const rows: SelectOption[] = []
  for (const group of orderModelProviders(directory.groups)) {
    const name = group.id === 'deepseek-account' ? t('provider.account') : group.name
    for (const model of group.models) {
      rows.push({
        id: rowId(group.id, model.id),
        label: model.name,
        group: { name: group.id, label: name },
        ...(directory.current !== null && directory.current.chain === undefined
          && directory.current.provider === group.id
          && directory.current.model === model.id
          ? { active: true } : {}),
      })
    }
  }
  for (const failure of directory.failures) {
    rows.push({
      id: `failure/${failure.id}`,
      label: failure.id === 'deepseek-account' ? t('provider.account') : failure.name,
      detail: t('option.loadError', { message: failure.message }),
    })
  }
  return rows
}

/**
 * Resolve a picked row back to its model selection by matching against the loaded
 * groups (the same data the rows were built from — ids stay opaque).
 *
 * A saved effort belongs to the selection, not to one row: it carries over only
 * when the destination model explicitly offers that level. Otherwise the
 * submission omits it so the destination's provider default applies — a stale
 * level (an older catalog entry, or a model whose provider discloses no ladder)
 * must never be re-submitted for the Host to refuse. When the session carries
 * no saved effort there is nothing to normalize, so the row's adapter default
 * applies as before.
 * @param state - the session's directory snapshot.
 * @param id - the picked row id.
 * @returns the row's model selection, or undefined for failure rows / stale ids.
 */
function selectionOf(state: ModelDirectoryState, id: string): ModelSelection | undefined {
  for (const group of state.groups) {
    for (const model of group.models) {
      if (rowId(group.id, model.id) !== id) continue
      const savedEffort = state.current?.reasoningEffort
      const retained = savedEffort !== undefined
        && model.reasoning?.efforts.some(level => level.id === savedEffort) === true
      const reasoningEffort = savedEffort === undefined
        ? model.reasoning?.defaultEffort
        : retained
          ? savedEffort
          : undefined
      return {
        provider: group.id,
        model: model.id,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      }
    }
  }
  return undefined
}

/** Dictionary namespace owned by this plugin. */
const NS = 'model'

/** Required services: the contribution registry, the seat's slot registry, locale, and the service's own faces. */
export const inject = ['commandUi', 'locale', 'sessions', 'slots', 'remote', 'remote.session']

/**
 * Client plugin body: mount ModelDirectoryResolver, register the `model` dictionaries,
 * then register the /model popup contribution and the composer model seat
 * over the service.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-model-selection: dictionaries')

  // Non-slot faces (the command description, the popup option builder) read
  // through the bound translate; the seat component reads the standard seat.
  const t = ctx.locale.bind(NS)

  ctx.plugin(ModelDirectoryResolver)

  if (typeof window !== 'undefined') {
    ctx.inject(['remote.settings'], (scope: ClientContext) => {
      scope.effect(() => mountPickerPreferences(scope), 'ui-model-selection: picker preference sync')
    })
  }

  // The host rules engine republishes `catalogRules.resolved` after every
  // settings update to either input namespace; re-read the mirror on that push
  // so the picker's rule decisions track the backend without a reload. A read
  // that resolves to the same map publishes nothing, so this cannot loop.
  ctx.effect(() => ctx.remote.$on('settings/document-updated', (ns) => {
    if (ns === 'enpoi-orchestration' || ns === 'llm-pi-ai') void refreshCatalogVisibility()
  }), 'ui-model-selection: catalog visibility refresh')

  // Recovery bridge for a failed first turn (a removed provider or an
  // unusable recorded route). The conversation service emits this event after
  // returning the prompt text to the draft; open the composer's model seat so
  // the operator can pick a live route immediately. The trigger owns its open
  // state, so a synthetic click is the only seam that keeps one picker
  // implementation; an already-open picker is left alone.
  ctx.effect(() => {
    if (typeof window === 'undefined') return () => {}
    const open = (): void => {
      const trigger = document.querySelector<HTMLButtonElement>('[data-model-trigger]')
      if (trigger === null || trigger.disabled || trigger.getAttribute('aria-expanded') === 'true') return
      trigger.focus()
      trigger.click()
    }
    window.addEventListener('dsh:model-picker-open', open)
    return () => { window.removeEventListener('dsh:model-picker-open', open) }
  }, 'ui-model-selection: failed-turn picker recovery')

  // Entry 1: the /model popupSelect over the shared directory.
  ctx.inject(['commandUi', 'modelDirectories'], (scope: ClientContext) => {
    const command = scope.get('commandUi') as CommandUiContract
    const models = scope.modelDirectories
    const sessions = scope.sessions
    scope.effect(() => command.register({
      name: 'model',
      label: () => t('command.label'),
      description: () => t('command.description'),
      icon: IconDataOutlineRegular,
      available: session => sessions.subagentAddress(session.sessionId) === undefined,
      ui: {
        kind: 'popupSelect',
        searchLabels: () => ({
          placeholder: t('search.placeholder'),
          empty: t('empty.models'),
          noResults: t('search.empty'),
        }),
        options: async (session) => {
          if (sessions.subagentAddress(session.sessionId) !== undefined) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          return optionsOf(await models.directoryFor(session.sessionId).load(), t)
        },
        onSelect: async (option, session) => {
          if (sessions.subagentAddress(session.sessionId) !== undefined) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          const directory = models.directoryFor(session.sessionId)
          const selection = selectionOf(directory.store.getSnapshot(), option.id)
          if (selection === undefined) {
            throw new Error('this provider\'s catalog failed to load — pick a model from a loaded group')
          }
          const result = await directory.select(selection)
          if (!result.ok) {
            if (result.error.code === 'session/writer-held') throw new Error(t('error.sessionInUse'))
            throw result.error
          }
        },
      },
    }), 'ui-model-selection: /model contribution')
  })

  // Entry 2: the composer's named model seat over the SAME directory.
  ctx.inject(['slots', 'modelDirectories'], (scope: ClientContext) => {
    const models = scope.modelDirectories
    const sessions = scope.sessions
    scope.slots.inject('conversation.input.model', () => scope.slots.register({
      name: 'conversation.input.model',
      locale: NS,
      children: {
        'conversation.input.model.label': { kind: 'single', scope: 'session', inline: true },
        'conversation.input.model.options': { kind: 'list', scope: 'session' },
        'conversation.input.model.pane': { kind: 'keyed', scope: 'session' },
      },
      inject: (sessionId): ModelSelectInjected => {
        // Session-less (first-run shell): the seat shows the shared catalog's
        // deployment default (`baidu/ernie-5.5-flash-preview:free`); the surrounding inert composer
        // keeps it locked, so there is no session to submit a selection to.
        if (sessionId === undefined) {
          return {
            available: true,
            // No session binding exists here, so the seat's session-scoped child slots
            // (label/options/pane) cannot render: the picker draws its built-in parts.
            sessionless: true,
            directory: models.hero,
            load: () => { void models.catalog.load().catch(() => { /* surfaced on the store */ }) },
            resolveText: text => ctx.locale.resolveText(text),
            select: () => Promise.resolve(undefined),
          }
        }
        const directory = models.directoryFor(sessionId)
        const available = sessions.subagentAddress(sessionId) === undefined
        return {
          available,
          directory: directory.store,
          load: () => {
            if (available) directory.load().catch(() => { /* surfaced on the store */ })
          },
          resolveText: text => ctx.locale.resolveText(text),
          select: (selection: ModelSelection) => available
            ? directory.select(selection)
            : Promise.resolve(undefined),
        }
      },
    }, ModelSelect))
  })
}
