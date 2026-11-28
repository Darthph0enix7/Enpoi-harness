/** Register interactive terminal tabs and explicit process cleanup with the sidebar. */
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { Context } from '@deepseek-ai/cordis'
import type { WebTerminalId, WebTerminalInfo } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { SidebarRightTabParamsMap, TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-terminal-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import { PluginArtworkTerminal } from '@deepseek-ai/dsh-client-ui-primitives'
import { TerminalGuide, type TerminalGuideInjected } from './TerminalGuide.tsx'
import { LazyTerminalBody, LazyTerminalDock } from './LazyTerminalSurface.tsx'
import { TerminalTitle } from './TerminalTitle.tsx'
import { AgentTerminalOpener, type AgentTerminalOpenerInjected } from './AgentTerminalOpener.tsx'
import type { TerminalDockInjected } from './dock-contract.ts'
import { TerminalDock as TerminalDockStore, TERMINAL_DOCK_TOGGLE_EVENT } from './dock.ts'
// import { TerminalRecovery, type TerminalRecoveryInjected } from './TerminalRecovery.tsx'
// import { TerminalCleanup, type TerminalCleanupInjected } from './TerminalCleanup.tsx'
import type { TerminalBodyInjected, TerminalInjected } from './face.ts'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'

/** Services needed by the terminal's two sidebar seats. */
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'webTerminals', 'theme', 'shortcuts']

/**
 * Register the terminal type, observable views and background process cleanup.
 * @param ctx - Client root Context with sidebar and terminal services.
 */
export function apply(ctx: Context): void {
  // let disposed = false
  // const recovered = new Map<SessionId, Promise<void>>()
  // ctx.effect(() => () => { disposed = true; recovered.clear() }, 'ui-sidebar-terminal.lifetime')
  const dock = new TerminalDockStore()
  const composeHolds = (): { sessionId: SessionId; tabId: string; contentId: string }[] => [
    ...ctx.sidebarRight.openTabs.getSnapshot().filter(tab => tab.kind === 'terminal'),
    ...dock.allTabs(),
  ]
  ctx.effect(() => {
    const sync = (): void => { ctx.webTerminals.retainTabs(composeHolds()) }
    const unsubscribe = ctx.sidebarRight.openTabs.subscribe(sync)
    const unsubscribeDock = dock.state.subscribe(sync)
    sync()
    return () => { unsubscribe(); unsubscribeDock(); ctx.webTerminals.retainTabs([]) }
  }, 'ui-sidebar-terminal.window-holds')
  const target = (sessionId: SessionId, key: string): SidebarRightTabParamsMap['terminal'] | undefined =>
    ctx.sidebarRight.tabDomain.occurrence(sessionId, { id: key as TabId }).navigation.getSnapshot().params
  const terminalId = (sessionId: SessionId, key: string): WebTerminalId | undefined => {
    const params = target(sessionId, key)
    return params !== undefined && 'terminalId' in params ? params.terminalId : undefined
  }
  const view = (sessionId: SessionId, key: string) => {
    const params = target(sessionId, key)
    const contentId = ctx.sidebarRight.tabDomain.occurrence(sessionId, { id: key as TabId }).navigation.getSnapshot().address
    return ctx.webTerminals.view(sessionId, key, contentId, terminalId(sessionId, key),
      params !== undefined && 'shellPath' in params ? params.shellPath : undefined)
  }
  const dockView = (modelKey: string) => {
    const split = modelKey.indexOf('\u0000')
    const sessionId = modelKey.slice(0, split) as SessionId
    const key = modelKey.slice(split + 1)
    const contentId = dock.session(sessionId).tabs.find(tab => tab.key === key)?.contentId ?? `${sessionId}:dock:${key}`
    return ctx.webTerminals.view(sessionId, key, contentId)
  }
  ctx.effect(() => {
    const toggle = (): void => { dock.toggle() }
    window.addEventListener(TERMINAL_DOCK_TOGGLE_EVENT, toggle)
    return () => { window.removeEventListener(TERMINAL_DOCK_TOGGLE_EVENT, toggle) }
  }, 'ui-sidebar-terminal.dock-toggle')
  const namespace = 'sidebarTerminal'
  const id = '@deepseek-ai/dsh-client-ui-sidebar-terminal'
  const t = ctx.locale.bind(namespace)
  ctx.effect(() => ctx.shortcuts.register({
    id: 'terminal.new' as ShortcutCommandId, label: () => t('new'), aliases: ['new terminal', 'shell'],
    defaults: {
      'desktop:macos': { code: 'Backquote', modifiers: ['control'] },
      'desktop:windows': { code: 'Backquote', modifiers: ['control'] },
      'desktop:linux': { code: 'Backquote', modifiers: ['control'] },
      'web:macos': { code: 'Backquote', modifiers: ['control'] },
      'web:windows': { code: 'Backquote', modifiers: ['control'] },
    },
    regions: ['page', 'editable', 'terminal'], modals: [],
    resolve: ({ target: element }) => {
      const target = ctx.sidebarRight.commandTarget(element)
      if (target === undefined) return { status: 'blocked', reason: t('shortcut.noSession') }
      return { status: 'handled', run: () => { ctx.sidebarRight.openTabFromTarget('terminal', target) } }
    },
  }), 'ui-sidebar-terminal: shortcut')
  ctx.effect(() => ctx.locale.register(namespace, { zh, en, ja, es, fr, de, ru, pt }), 'ui-sidebar-terminal.copy')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id, kind: 'terminal', multiple: true, priority: 'builtin', title: () => t('title'),
    guide: [{ id: 'new', order: 20, title: () => t('new'), description: () => t('description'), icon: PluginArtworkTerminal }],
  }), 'ui-sidebar-terminal.type')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler('terminal', (sessionId, tab) => {
    ctx.webTerminals.close(sessionId, tab.id, tab.contentId, terminalId(sessionId, tab.id))
  }), 'ui-sidebar-terminal.close')
  const inject = (sessionId: SessionId): TerminalInjected => ({
    view: key => view(sessionId, key),
    keyedHooks: { terminal: key => view(sessionId, key).state },
  })
  const theme: TerminalBodyInjected['hooks']['theme'] = {
    getSnapshot: () => ctx.theme.getTheme(),
    subscribe: listener => ctx.on('theme/change', listener),
  }
  // enpoi: the terminal page draws its own tab strip. The rail presentation hides
  // the docking kit's strip, so the terminal's several occurrences need a visible
  // list, a new control and per-chip activation here. Membership follows the
  // sidebar inventory; each chip reads its own live terminal state for its name.
  const tabLists = new Map<SessionId, TerminalBodyInjected['hooks']['terminalTabs']>()
  const terminalTabs = (sessionId: SessionId): TerminalBodyInjected['hooks']['terminalTabs'] => {
    let hook = tabLists.get(sessionId)
    if (hook === undefined) {
      let cached: readonly string[] = []
      let signature: string | undefined
      hook = {
        getSnapshot: () => {
          const next = ctx.sidebarRight.tabsIn(sessionId)
            .filter(tab => tab.kind === 'terminal')
            .map(tab => tab.id as string)
          const current = next.join('\u0000')
          if (current !== signature) {
            signature = current
            cached = next
          }
          return cached
        },
        subscribe: listener => ctx.sidebarRight.openTabs.subscribe(() => { listener() }),
      }
      tabLists.set(sessionId, hook)
    }
    return hook
  }
  const bodyInject = (sessionId: SessionId): TerminalBodyInjected => ({
    ...inject(sessionId),
    hooks: { theme, terminalTabs: terminalTabs(sessionId) },
    openTerminal: () => { ctx.sidebarRight.openTabIn(sessionId, 'terminal') },
    closeTerminal: (key) => { ctx.sidebarRight.closeIn(sessionId, key as TabId) },
    activateTerminal: (key) => { ctx.sidebarRight.focus(key as TabId) },
  })
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({
    name: 'sidebar.right.tab.guide.entry', key: id, locale: namespace,
    inject: (sessionId): TerminalGuideInjected => ({
      hooks: { shortcuts: ctx.shortcuts.catalog },
      loadShells: signal => ctx.webTerminals.launchShells(sessionId, signal),
      selectShell: (path) => { ctx.webTerminals.selectShell(path) },
    }),
  }, TerminalGuide)), 'ui-sidebar-terminal.guide')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab', key: id, locale: namespace,
      inject: bodyInject,
    }, LazyTerminalBody,
  )), 'ui-sidebar-terminal.body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab.title', key: id, locale: namespace, inject }, TerminalTitle,
  )), 'ui-sidebar-terminal.title')
  const openAgentTerminals = (sessionId: SessionId, terminals: readonly WebTerminalInfo[]): void => {
    for (const info of terminals) {
      if (info.origin !== 'agent' || info.state !== 'running' || ctx.webTerminals.isRepresented(sessionId, info.id)) continue
      const before = new Set(ctx.sidebarRight.tabsIn(sessionId).map(tab => tab.id))
      ctx.sidebarRight.openTabIn(sessionId, 'terminal', { params: { terminalId: info.id } })
      // Binding before the body mounts keeps the tab attached to this terminal across reload.
      const opened = ctx.sidebarRight.tabsIn(sessionId).find(tab => tab.kind === 'terminal' && !before.has(tab.id))
      if (opened !== undefined) ctx.webTerminals.bind(sessionId, opened.contentId, info.id)
    }
  }
  // Terminals each Session's latest roster listed under Agent control. One that leaves the roster while the Agent
  // controls it was ended by the Agent or its Session, so this window closes the tabs bound to it.
  const agentControlled = new Map<SessionId, ReadonlySet<WebTerminalId>>()
  const closeEndedAgentTerminals = (sessionId: SessionId, terminals: readonly WebTerminalInfo[]): void => {
    const listed = new Set(terminals.map(info => info.id))
    const ended = new Set([...agentControlled.get(sessionId) ?? []].filter(terminal => !listed.has(terminal)))
    const controlled = terminals.filter(info => info.origin === 'agent' && info.control === 'agent')
    agentControlled.set(sessionId, new Set(controlled.map(info => info.id)))
    if (ended.size === 0) return
    for (const tab of ctx.sidebarRight.tabsIn(sessionId)) {
      const bound = tab.kind === 'terminal' ? ctx.webTerminals.boundTerminal(sessionId, tab.contentId) : undefined
      if (bound !== undefined && ended.has(bound)) ctx.sidebarRight.closeIn(sessionId, tab.id)
    }
  }
  const watches = new Map<SessionId, AgentTerminalOpenerInjected>()
  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'agent-terminals', locale: namespace,
    inject: (sessionId): AgentTerminalOpenerInjected => {
      let watch = watches.get(sessionId)
      if (watch === undefined) {
        watch = {
          watchAgentTerminals: () => ctx.webTerminals.watch(sessionId, (terminals) => {
            closeEndedAgentTerminals(sessionId, terminals)
            openAgentTerminals(sessionId, terminals)
          }),
        }
        watches.set(sessionId, watch)
      }
      return watch
    },
  }, AgentTerminalOpener)), 'ui-sidebar-terminal.agent-terminals')
  // enpoi: the bottom terminal dock renders in the frame overlay and keeps its
  // own occurrences; the rail's bottom-terminal control dispatches the toggle.
  const dockFace: TerminalDockInjected = {
    hooks: { dock: dock.state, theme },
    keyedHooks: { dockTerminal: key => key === '' ? undefined : dockView(key).state },
    view: dockView,
    openTab: (sessionId) => { dock.open(sessionId) },
    closeTab: (sessionId, key) => {
      const closed = dock.close(sessionId, key)
      if (closed !== undefined) ctx.webTerminals.close(sessionId, key, closed.contentId)
    },
    activateTab: (sessionId, key) => { dock.activate(sessionId, key) },
    toggleDock: () => { dock.toggle() },
    setDockHeight: (px) => { dock.setHeight(px) },
  }
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'enpoi-bottom-terminal', order: 10, locale: namespace,
    inject: (): TerminalDockInjected => dockFace,
  }, LazyTerminalDock)), 'ui-sidebar-terminal.dock')
  // ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
  //   name: 'conversation.session.header.actions', id, locale: namespace,
  //   inject: (sessionId): TerminalRecoveryInjected => ({
  //     restore: () => {
  //       let pending = recovered.get(sessionId)
  //       if (pending === undefined) {
  //         for (const tab of ctx.sidebarRight.tabsIn(sessionId)) {
  //           if (tab.kind === 'terminal') view(sessionId, tab.id)
  //         }
  //         pending = ctx.webTerminals.recover(sessionId).then((terminals) => {
  //           if (disposed) return
  //           for (const info of terminals) ctx.sidebarRight.openTabIn(sessionId, 'terminal', {
  //             params: { terminalId: info.id },
  //           })
  //         }).catch((error: unknown) => { recovered.delete(sessionId); throw error })
  //         recovered.set(sessionId, pending)
  //       }
  //       return pending
  //     },
  //   }),
  // }, TerminalRecovery)), 'ui-sidebar-terminal.recovery')
  // ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
  //   name: 'shell.overlay', id, locale: namespace,
  //   inject: (): TerminalCleanupInjected => ({
  //     hooks: { closeFailures: ctx.webTerminals.closeFailures },
  //     retryClose: (terminalId) => { ctx.webTerminals.retryClose(terminalId) },
  //   }),
  // }, TerminalCleanup)), 'ui-sidebar-terminal.cleanup')
}
