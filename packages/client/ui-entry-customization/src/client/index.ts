/** Rows for the More menus of the left sidebar, Conversation View tabs, and right-sidebar guide. */
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
// Type-only: the Remote client merge (ctx.remote.agentPresets) used to resolve
// the deployment's authoring preset instead of naming an id.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { resolveAuthoringPresetId } from '@deepseek-ai/dsh-agent-preset-registry/authoring'
import { EntryMenuContent, type EntryMenuInjected, type EntryRegion } from './EntryMenuContent.tsx'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** More menu rows: navigation actions, and Creator draft prompts. */
    entryCustomization: keyof typeof en
  }
}

/** Services used by the menu rows' footer actions; the optional `pluginNavigation` shows the discovery row while present. */
export const inject = ['slots', 'locale', 'uiWorkspace']

/**
 * Register the same menu rows into each region's More menu.
 * @param ctx - Browser context with slot, locale, and Workspace services, and the optional plugin navigation.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('entryCustomization', { en, zh, ja, es, fr, de, ru, pt }))
  const t = ctx.locale.bind('entryCustomization')
  // The Plugins page provides its navigation only while the current Peer may use it.
  const pluginNavigation = createSnapshotStore(false)
  ctx.inject(['pluginNavigation'], (scope: Context) => {
    scope.effect(() => {
      pluginNavigation.set(true)
      return () => { pluginNavigation.set(false) }
    }, 'entry-customization: plugin navigation presence')
  })
  // Resolve the roster at click time so a profile that has not mounted the
  // picker's store still finds the authoring preset. A failed read falls back
  // to the fork's id, matching the preset the profile ships.
  const resolveAuthoringPreset = async (scope: Context): Promise<string | undefined> => {
    try {
      const roster = await scope.get('remote')?.agentPresets.list()
      if (roster?.ok === true) return resolveAuthoringPresetId(roster.value.presets) ?? 'creator'
    } catch {
      // A Host without the roster service still ships one authoring seat in this fork.
    }
    return 'creator'
  }
  // A starter draft is the bare /plugin command for a fresh Creator session. It
  // replaces the target's draft (never appends) and leaves a person's unsent
  // draft alone by declaring which prefixes belong to these starters. The
  // localized opening is kept too, so a Creator draft opened by the bare
  // command remains ours when the next starter replaces it.
  const starterPrefixes = (): string[] => ['/plugin ', t('createPrompt.plugin')]
  const pluginDraft = (): string => '/plugin '
  const startPluginDraft = (prompt: string, submit: boolean): void => {
    void resolveAuthoringPreset(ctx).then((agentPreset) => {
      if (agentPreset === undefined) return
      ctx.uiWorkspace.startSession(undefined, {
        agentPreset,
        prompt,
        whenDraftExists: 'replace',
        starterPrefixes: starterPrefixes(),
        ...(submit ? { submitAfterInitialize: true } : {}),
      })
    })
  }
  // The /plugin command maps to the same creator flow; trailing text becomes the
  // request and is sent, while a bare /plugin only prefills the editable prefix.
  const registerPluginCommand = (scope: Context): void => {
    const registry = scope.get('commandUi') as unknown as {
      register(contribution: {
        name: string
        label(): string
        description(): string
        available(session: { sessionId: string }): boolean
        ui: { kind: 'action'; acceptsArguments?: boolean; run(session: { sessionId: string }, args?: string): void }
      }): () => void
    } | undefined
    if (registry === undefined) return
    scope.effect(() => registry.register({
      name: 'plugin',
      label: () => t('command.plugin.label'),
      description: () => t('command.plugin.description'),
      available: () => true,
      ui: {
        kind: 'action',
        acceptsArguments: true,
        run: (_session, args) => {
          const base = t('createPrompt.plugin')
          const request = args?.trim() ?? ''
          startPluginDraft(request === '' ? base : `${base}${request}`, request !== '')
        },
      },
    }), 'entry-customization: /plugin command')
  }
  ctx.inject(['commandUi'], registerPluginCommand)

  const injected = (region: EntryRegion): EntryMenuInjected => ({
    region,
    hooks: { pluginNavigation },
    browsePlugins: () => {
      ctx.get('productAnalytics')?.track('more_menu_item_click', { region, action: 'browse_plugins' })
      ctx.get('pluginNavigation')?.openList()
    },
    createPlugin: () => {
      ctx.get('productAnalytics')?.track('more_menu_item_click', { region, action: 'create_plugin' })
      // The authoring seat is a role, not an id: upstream ships `cordis`, this
      // fork ships `creator`, and a deployment may mark its own declaration.
      startPluginDraft(pluginDraft(), false)
    },
  })
  ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
    name: 'sidebar.panellist.actions', id: 'entry-customization', locale: 'entryCustomization',
    inject: () => injected('sidebar'),
  }, EntryMenuContent))
  ctx.slots.inject('conversation.session.header.views.actions', () => ctx.slots.register({
    name: 'conversation.session.header.views.actions', id: 'entry-customization', locale: 'entryCustomization',
    inject: () => injected('conversation'),
  }, EntryMenuContent))
  ctx.slots.inject('sidebar.right.tab.guide.actions', () => ctx.slots.register({
    name: 'sidebar.right.tab.guide.actions', id: 'entry-customization', locale: 'entryCustomization',
    inject: () => injected('rightbar'),
  }, EntryMenuContent))
}
