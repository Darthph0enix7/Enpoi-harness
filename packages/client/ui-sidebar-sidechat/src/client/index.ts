/**
 * Browser half: register the Side chat tab type, its guide entry, its shortcut,
 * its body and title seats, and its dictionaries.
 *
 * The panel is a right-Sidebar page, so opening it sits beside the main chat
 * without touching that chat's composer or model selection. The Host owns the
 * in-memory threads; this plugin binds the panel to the `sideChat` Remote
 * namespace and the shared model picker.
 */
import { createElement } from 'react'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SIDE_CHAT_ID, SIDE_CHAT_KIND, sideChatDefinition } from './definition.tsx'
import { createSideChatFace, type SideChatModelDirectoryFor } from './face.ts'
import { SideChatBody } from './SideChatBody.tsx'
import { SideChatTitle } from './SideChatTitle.tsx'
import { SideChatSettings, type SideChatSettingsFace } from './SideChatSettings.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'

export type { SideChatBodyProps } from './SideChatBody.tsx'
export type { SideChatFace, SideChatModelDirectory, SideChatModelDirectoryFor, SideChatRemote } from './face.ts'
export type { SidebarChatKey } from './locales.ts'
export { FREE_ROUTE, createSideChatFace, routeRequest } from './face.ts'
export { loadActiveThread, loadDraft, loadRoute, saveActiveThread, saveDraft, saveRoute } from './draft.ts'
export { SIDE_CHAT_ERROR_KEYS, sideChatErrorKey } from './errors.ts'
export { SIDE_CHAT_ID, SIDE_CHAT_KIND, SideChatGlyph, sideChatDefinition } from './definition.tsx'
export { SideChatBody } from './SideChatBody.tsx'
export { SideChatTitle } from './SideChatTitle.tsx'
export { SideChatSettings } from './SideChatSettings.tsx'
export type { SideChatSettingsFace, SideChatSettingsProps } from './SideChatSettings.tsx'

/** This package's copy namespace. */
const NS = 'sidebarChat'

/** Required browser services: slots, copy, the right Sidebar, the Remote face, and the shared model directory. */
export const inject = [
  'slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'remote', 'remote.sideChat', 'remote.settings', 'modelDirectories',
]

/**
 * Client plugin body: register the type, shortcut, dictionaries, body, and title.
 * @param ctx - client root context carrying the registry, slots, Remote face, and model directories.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  const modelT = ctx.locale.bind('model')
  const face = createSideChatFace(ctx.remote, ctx.remote.settings)
  const modelDirectoryFor: SideChatModelDirectoryFor = (sessionId: SessionId) => {
    try {
      return ctx.modelDirectories.directoryFor(sessionId)
    } catch {
      return undefined
    }
  }
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-sidebar-sidechat: dictionaries')
  ctx.effect(() => ctx.sidebarRightTabs.register(sideChatDefinition(t)), 'ui-sidebar-sidechat: type')
  ctx.inject(['shortcuts'], (scope) => {
    scope.effect(() => scope.shortcuts.register({
      id: 'sideChat.open' as ShortcutCommandId,
      label: () => t('guide.title'),
      aliases: ['side chat', 'side question', 'btw'],
      defaults: {
        'desktop:macos': { code: 'KeyS', modifiers: ['primary', 'alt'] },
        'desktop:windows': { code: 'KeyS', modifiers: ['primary', 'alt'] },
        'desktop:linux': { code: 'KeyS', modifiers: ['primary', 'alt'] },
        'web:macos': { code: 'KeyS', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyS', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable', 'terminal'],
      modals: [],
      resolve: ({ target: element }) => {
        const target = scope.sidebarRight.commandTarget(element)
        if (target === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
        return { status: 'handled', run: () => { scope.sidebarRight.openTabFromTarget(SIDE_CHAT_KIND, target) } }
      },
    }), 'ui-sidebar-sidechat: shortcut')
  })
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab', key: SIDE_CHAT_ID, locale: NS },
    props => createElement(SideChatBody, { ...props, face, modelDirectoryFor, modelT }),
  )), 'ui-sidebar-sidechat: body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab.title', key: SIDE_CHAT_ID },
    SideChatTitle,
  )), 'ui-sidebar-sidechat: title')
  if (ctx.remote.settings !== undefined) {
    const settingsFace: SideChatSettingsFace = {
      describe: () => ctx.remote.settings.describe(),
      mutate: (ns, ops, revision) => ctx.remote.settings.mutate(
        ns,
        ops.map(op => ({ op: op.op, path: [...op.path], value: op.value as never })),
        revision,
      ),
    }
    try {
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'side-chat', order: 60, locale: NS,
        label: () => t('settings.title'),
        children: {},
        inject: () => ({ face: settingsFace }),
      }, SideChatSettings)), 'ui-sidebar-sidechat: settings')
    } catch {
      // A host without the settings shell still gets the side-chat panel.
    }
  }
}
