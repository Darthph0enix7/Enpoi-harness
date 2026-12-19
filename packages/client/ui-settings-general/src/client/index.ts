/**
 * Settings shell and ownerless-copy plugin, browser half: renders the
 * `sidebar.settings` occupant — panel chrome, section navigation, and the
 * onboarding stage — and registers everything on the Settings pages that
 * belongs to no single feature: the trigger/header chrome content,
 * local-document action, General section, `settings` dictionaries, and the
 * Host release change confirmation.
 * Feature-owned rows and sections stay with their features.
 * Export discipline: packages/client/AGENTS.md.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the remoteAccess service merge (ctx.remoteAccess).
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: pulls the ctx.remote merge and its fixed Host facts.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the ctx.modules merge.
import type {} from '@deepseek-ai/dsh-client-modules/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { closeTopModal, getDeviceRuntime } from '@deepseek-ai/dsh-client-ui-primitives'
import { resolveSlotLabel, type HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the settings slot declarations plus the ctx.configForms Context
// merge. Cross-plugin collaboration goes through the service, never a value
// import (client bundle purity gate).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls ctx.locale into this program.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
// Type-only: Session catalog, model directory, and workspace navigation for desktop notifications.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  SettingsOnboardingStep, SettingsRootInjected, SettingsSectionRow,
} from './shell-contract.ts'
import { createSettingsShellStore } from './shell-store.ts'
import { SettingsSurfaceSlot, SettingsTriggerSlot } from './SettingsRoot.tsx'
import { connectionDiagnosisSource } from './connection-status.ts'
import { DesktopUpdateBadge } from './DesktopUpdateIndicator.tsx'
import type { DesktopUpdateBridge } from '../types.ts'
import { DesktopChannelSource } from './desktop-channel-source.ts'
import { DesktopChannelRow, DesktopChannelToast } from './DesktopChannelRow.tsx'
import { DesktopUpdateSource } from './desktop-update-source.ts'
import { CloseLabel, HeaderContent, TriggerContent } from './chrome.tsx'
import { SettingsSectionView } from './SettingsSectionView.tsx'
import { CurrentVersionRow } from './CurrentVersionRow.tsx'
import { DeveloperToolsRow, type DeveloperToolsRowInjected } from './DeveloperToolsRow.tsx'
import { GeneralSection } from './GeneralSection.tsx'
import { SettingsDocumentAction } from './SettingsDocumentAction.tsx'
import type { SettingsDocumentActionInjected } from './SettingsDocumentAction.tsx'
import { SettingsDocumentStore } from './settings-document-store.ts'
import { createSettingsDocumentView } from './settings-document-open.ts'
import { HostReleasePrompt, type HostReleasePromptInjected } from './HostReleasePrompt.tsx'
import { reloadForNewRelease } from './clean-reload.ts'
import { en, ja, es, fr, de, ru, pt, zh, type SettingsKey } from './locales.ts'
import { DesktopNotificationsRow, type DesktopNotificationsRowInjected } from './DesktopNotificationsRow.tsx'
import { NotificationPermissionChip, type NotificationPermissionChipInjected } from './NotificationPermissionChip.tsx'
import { NotificationCenter, notificationStorage, type NotificationApprovalEvent, type NotificationQuotaParkEvent, type NotificationTurnEvent } from './notification-center.ts'
import { NotificationPermissionPrompt } from './notification-permission-prompt.ts'
import { NotificationSettingsController } from './notification-settings.ts'
import { NotificationRegistries, fetchEffectiveRoleRows } from './notification-registries.ts'
import { sessionFactsFromList, parentTitleFromList, mainSessionIdFromList } from './notification-session.ts'
import {
  NotificationDedupe, NotificationLeader,
  type NotificationConfigFields, type PresetNameSource,
} from './notifications.ts'
import {
  browserLocalStorage, browserNotificationPermission, browserVisibleAndFocused, focusBrowserWindow,
  requestBrowserNotificationPermission, showBrowserNotification, watchBrowserFocus, watchUserGesture,
} from './notification-browser.ts'

export type {
  SettingsOnboardingStep, SettingsRootComponentProps, SettingsRootInjected, SettingsSectionRow,
  SettingsUiService,
} from './shell-contract.ts'
export type {
  CloseLabelProps, HeaderContentProps, TriggerContentProps,
} from './chrome.tsx'
export type {
  GeneralSectionComponentProps,
} from './GeneralSection.tsx'
export type { SettingsDocumentActionInjected, SettingsDocumentActionProps } from './SettingsDocumentAction.tsx'
export type { SettingsDocumentLocation, SettingsDocumentState, SettingsDocumentView } from './settings-document-store.ts'
export { SettingsDocumentStore } from './settings-document-store.ts'
export type { SettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shell chrome + shell-owned General section copy. */
    settings: SettingsKey
  }
}

/** Dictionary namespace owned by this plugin (shell chrome + General copy). */
const NS = 'settings'

/**
 * Required services (cordis fiber inject). The target slots are declared by
 * ui-settings' apply, whose activation order relative to this one is NOT
 * constrained; registrations depend on their slots through `slots.inject()`.
 */
export const inject = ['slots', 'locale', 'connection', 'remote', 'remote.settings', 'configForms', 'shortcuts', 'modules', 'remoteAccess', 'sessions', 'modelDirectories', 'uiWorkspace']

/**
 * Register the `settings` dictionaries, the chrome content, and the General
 * section, each once its slot declaration is on the ledger.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'developer-tools', order: 15, locale: NS,
    inject: (): DeveloperToolsRowInjected => ({
      hooks: { developerTools: ctx.configForms.developerTools.enabled },
      setEnabled: async (enabled) => {
        const settings = ctx.configForms.get<{ enabled: boolean }>('ui-settings')
        const previous = settings.getSnapshot().value?.enabled
        const timestamp = Date.now()
        await ctx.configForms.developerTools.setEnabled(enabled)
        if (previous !== undefined && previous !== enabled && settings.getSnapshot().value?.enabled === enabled) {
          ctx.get('productAnalytics')?.track('code_work_view_toggle', { is_enabled: enabled }, timestamp)
        }
      },
    }),
  }, DeveloperToolsRow))
  // Version information follows the core preferences.
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'current-version', order: 100, locale: NS,
  }, CurrentVersionRow))
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-general: dictionaries')
  const connection = ctx.get('connection') as ConnectionHandle
  const connectionDiagnosis: HostObservable<string | undefined> = connectionDiagnosisSource(connection)
  const carrier = (globalThis as typeof globalThis & { dshDesktop?: { protocolVersion: number; updates?: DesktopUpdateBridge } }).dshDesktop
  const desktopUpdate = new DesktopUpdateSource(carrier?.protocolVersion === 1 ? carrier.updates : undefined)
  ctx.effect(() => () => { desktopUpdate.dispose() }, 'ui-settings-general: desktop update carrier')
  const channelBridge = carrier?.protocolVersion === 1 ? carrier.updates?.channels : undefined
  if (channelBridge !== undefined) {
    const channel = new DesktopChannelSource(channelBridge)
    ctx.effect(() => () => { channel.dispose() }, 'ui-settings-general: desktop channel')
    ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'desktop-update-channel', order: 95, locale: NS,
      inject: () => ({ hooks: { channel: channel.store }, select: (value: 'nightly' | 'stable') => channel.select(value) }),
    }, DesktopChannelRow))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay', id: 'desktop-channel-toast', locale: NS,
      inject: () => ({ hooks: { channel: channel.store },
        dismiss: (sequence: number) => { channel.dismissNotice(sequence) }, openConfiguration: () => { desktopUpdate.open() } }),
    }, DesktopChannelToast))
  }

  ctx.slots.inject('sidebar.toggle.badge', () => ctx.slots.register({
    name: 'sidebar.toggle.badge', locale: NS,
    inject: () => ({ hooks: { desktopUpdate: desktopUpdate.store, connectionState: connection.state } }),
  }, DesktopUpdateBadge))

  // Copy freshness is framework-owned: components read the standard `t`
  // seat, and the nav label is a thunk the owner resolves per render — no
  // locale/change re-registration wiring.
  const t = ctx.locale.bind(NS)

  // Desktop notifications: Host-synced preferences, one General settings row,
  // and the live turn-end center over the sessions/workspace services.
  const notificationConfig = ctx.configForms.get<NotificationConfigFields>('ui-settings-general')
  const requestNotificationPermission = async () => {
    const result = await requestBrowserNotificationPermission()
    // A gesture or chip request changes permission outside the focus watcher;
    // republish so delivery and the settings switch read the new state.
    notificationSettings.refresh()
    return result
  }
  const notificationSettings = new NotificationSettingsController(notificationConfig, {
    get: browserNotificationPermission,
    request: requestNotificationPermission,
    subscribe: watchBrowserFocus,
  })
  ctx.effect(() => () => { notificationSettings.dispose() }, 'ui-settings-general: desktop notification settings')
  const notificationPermissionPrompt = new NotificationPermissionPrompt({
    enabled: () => notificationSettings.store.getSnapshot().preferences.enabled,
    permission: browserNotificationPermission,
    request: requestNotificationPermission,
    subscribe: (listener) => {
      const unwatchFocus = watchBrowserFocus(listener)
      const unwatchSettings = notificationSettings.store.subscribe(listener)
      return () => {
        unwatchFocus()
        unwatchSettings()
      }
    },
    gestures: watchUserGesture,
  })
  ctx.effect(() => () => { notificationPermissionPrompt.dispose() }, 'ui-settings-general: desktop notification permission prompt')
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'desktop-notification-permission', locale: NS,
    inject: (): NotificationPermissionChipInjected => ({
      hooks: { prompt: notificationPermissionPrompt.store },
      allow: () => { void notificationPermissionPrompt.allow() },
      dismiss: () => { notificationPermissionPrompt.dismiss() },
    }),
  }, NotificationPermissionChip))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'desktop-notifications', order: 12, locale: NS,
    inject: (): DesktopNotificationsRowInjected => ({
      hooks: { notifications: notificationSettings.store },
      setEnabled: async (enabled) => { await notificationSettings.setEnabled(enabled) },
      setOption: async (field, value) => { await notificationSettings.setOption(field, value) },
    }),
  }, DesktopNotificationsRow))
  const notificationRegistries = new NotificationRegistries({
    presets: async () => {
      try {
        const result = await ctx.remote.agentPresets.list()
        if (!result.ok) return undefined
        return result.value.presets.map((preset): PresetNameSource => ({
          id: preset.id,
          ...(preset.name === undefined ? {} : { name: preset.name }),
        }))
      } catch {
        return undefined
      }
    },
    roles: fetchEffectiveRoleRows,
  })
  ctx.effect(() => {
    const storage = notificationStorage(() => browserLocalStorage())
    const dedupe = new NotificationDedupe(storage)
    const leader = new NotificationLeader(storage)
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const center = new NotificationCenter({
      subscribe: listener => ctx.remote.$on('api-session/turn-end', (sessionId, turn, outcome) => {
        const event: NotificationTurnEvent = { sessionId, turn, outcome }
        listener(event)
      }),
      subscribeContextFold: listener => ctx.remote.$on('api-session/context-fold', (sessionId, fold) => {
        listener({ sessionId, ...fold })
      }),
      subscribeQuotaPark: listener => ctx.remote.$on('api-session/quota-park', (sessionId, signal) => {
        const event: NotificationQuotaParkEvent = { sessionId, ...signal }
        listener(event)
      }),
      preferences: () => notificationSettings.store.getSnapshot().preferences,
      permission: () => notificationSettings.store.getSnapshot().permission,
      session: id => sessionFactsFromList(ctx.sessions.list.getSnapshot(), id as SessionId),
      parentTitle: parentId => parentTitleFromList(ctx.sessions.list.getSnapshot(), parentId),
      presets: () => notificationRegistries.presets(),
      roles: () => notificationRegistries.roles(),
      catalogGroups: () => ctx.modelDirectories.catalog.store.getSnapshot().value?.groups,
      currentMainSessionId: () => mainSessionIdFromList(ctx.sessions.list.getSnapshot()),
      visibleAndFocused: browserVisibleAndFocused,
      translate: () => (key, params) => t(key, params),
      show: (shown) => {
        showBrowserNotification(shown, () => { center.activate(shown.sessionId) })
      },
      focusWindow: focusBrowserWindow,
      openSession: (id) => {
        const sessionId = id as SessionId
        const target = ctx.sessions.subagentAddress(sessionId) ?? sessionId
        ctx.uiWorkspace.openSession(target)
      },
      dedupe,
      leader,
    })
    // Approval asks arrive through ui-approval's waterfall consumer (the ask
    // has no turn-end event); expose the center as a tiny notifier so the
    // approval UI can raise "Approval needed — <role> in <session>".
    const disposeApprovalNotifications = ctx.reflect.provide('approvalNotifications' as never, {
      notifyApproval: (event: NotificationApprovalEvent) => { center.handleApprovalAsk(event) },
    })
    void notificationRegistries.refreshPresets()
    void notificationRegistries.refreshRoles()
    leader.renew()
    if (typeof setInterval === 'function') heartbeat = setInterval(() => { leader.renew() }, 1000)
    const disposePresets = ctx.remote.$on('settings/document-updated', (ns) => {
      if (ns === 'agent-preset-registry') void notificationRegistries.refreshPresets()
      if (ns === 'enpoi-orchestration') void notificationRegistries.refreshRoles()
    })
    const disposeReset = ctx.on('connection/reset', () => {
      void notificationRegistries.refreshPresets()
      void notificationRegistries.refreshRoles()
    })
    return () => {
      disposeApprovalNotifications()
      disposePresets()
      disposeReset()
      if (heartbeat !== undefined) clearInterval(heartbeat)
      center.dispose()
    }
  }, 'ui-settings-general: desktop notifications')
  // The Settings shell publishes its close action here once the seat registers;
  // the document action closes the same panel the header button does.
  let closeSettingsPanel: () => void = () => {}
  // The shared ConfigForms mirror updates after document commits and reconnects.
  const documentController = ctx.remote.$host.isLoopback
    ? new SettingsDocumentStore(
      ctx.configForms.describe(),
      createSettingsDocumentView(ctx, () => { closeSettingsPanel() }),
    )
    : undefined
  const documentInjected = documentController === undefined
    ? undefined
    : (): SettingsDocumentActionInjected => ({
      controller: documentController,
      hooks: { snapshot: documentController.store },
    })
  ctx.effect(() => () => { documentController?.dispose() }, 'ui-settings-general: document action directory')
  // The settings shell: this package occupies the sidebar-owned hole and
  // declares the settings slots. Ledger → nav-row projection as an observable
  // source (uSES contract: getSnapshot returns the cached rows until the
  // ledger version moves). Labels may be locale-following thunks, so the cache
  // key includes the locale revision and subscribers ride both sources.
  let rowsVersion = -1
  let rowsRevision = -1
  let rows: readonly SettingsSectionRow[] = []
  let onboardingVersion = -1
  let onboardingSteps: readonly SettingsOnboardingStep[] = []
  let openSectionImpl: (id: string) => void = () => {}
  const onboardingRequest = createSnapshotStore<{ requested: boolean; stepId?: string }>({ requested: false })
  const shellInjected = (): SettingsRootInjected => ({
    clearOnboardingRequest: () => {
      onboardingRequest.set({ requested: false })
    },
    requestOnboardingStep: (stepId) => {
      onboardingRequest.update((s) => { s.stepId = stepId })
    },
    openDesktopUpdate: () => { desktopUpdate.open() },
    publishOpenSection: (handler) => {
      openSectionImpl = handler
      return () => { if (openSectionImpl === handler) openSectionImpl = () => {} }
    },
    reconnect: () => { connection.reconnect() },
    hooks: {
      shortcuts: ctx.shortcuts.catalog,
      desktopUpdate: desktopUpdate.store,
      device: getDeviceRuntime(),
      connectionState: connection.state,
      connectionDiagnosis,
      onboardingRequest,
      sections: {
        getSnapshot: () => {
          const version = ctx.slots.getVersion('settings.section')
          const revision = ctx.locale.getSnapshot().revision
          if (version !== rowsVersion || revision !== rowsRevision) {
            rowsVersion = version
            rowsRevision = revision
            rows = ctx.slots.entries('settings.section')
              .map(e => ({
                /* v8 ignore next -- list-slot registration requires id (SlotCore rejects an entry without one) */
                id: e.options.id ?? '',
                order: e.options.order ?? 0,
                label: resolveSlotLabel(e.options.label) ?? '',
              }))
              .sort((a, b) => a.order - b.order)
          }
          return rows
        },
        subscribe: (listener) => {
          const offLedger = ctx.slots.subscribe('settings.section', listener)
          const offLocale = ctx.locale.subscribe(listener)
          return () => {
            offLedger()
            offLocale()
          }
        },
      },
      onboardingSteps: {
        getSnapshot: () => {
          const version = ctx.slots.getVersion('settings.onboarding')
          if (version !== onboardingVersion) {
            onboardingVersion = version
            onboardingSteps = ctx.slots.entries('settings.onboarding')
              .map(e => ({
                /* v8 ignore next -- list-slot registration requires id */
                id: e.options.id ?? '',
                order: e.options.order ?? 0,
              }))
              .sort((a, b) => a.order - b.order)
          }
          return onboardingSteps
        },
        subscribe: listener => ctx.slots.subscribe('settings.onboarding', listener),
      },
    },
  })
  // Cross-plugin door to the panel: any feature may open Settings on a section
  // (the capabilities drawer links to Permissions and Dynamic this way).
  ctx.effect(() => ctx.provide('settingsUi', {
    openSection: (id) => { openSectionImpl(id) },
    requestOnboarding: () => { onboardingRequest.update((s) => { s.requested = true }) },
  }), 'ui-settings-general: settingsUi service')

  // The settings shell reads this host's configuration, so it follows access to its description.
  ctx.remoteAccess.whenAccess('settings/describe', () => {
    // One shell store is shared by the sidebar trigger and the stable root
    // surface. The sidebar chrome can swap between desktop column and compact
    // drawer without resetting the open section or the mounted panel.
    const shellHandle = createSettingsShellStore()
    const shellInstance = shellHandle.create()
    const shellStore: typeof shellHandle = { ...shellHandle, create: () => shellInstance }
    closeSettingsPanel = () => { shellInstance.actions.close() }
    // The rail trigger and this command share the declared owner store, so the
    // palette entry opens and closes the same surface as the mouse control.
    const disposeCommand = ctx.shortcuts.register({
      id: 'settings.open' as ShortcutCommandId, label: () => t('shortcut.open'), aliases: ['settings', 'preferences'],
      defaults: {
        'desktop:macos': { code: 'Comma', modifiers: ['primary'] },
        'desktop:windows': { code: 'Comma', modifiers: ['primary'] },
        'desktop:linux': { code: 'Comma', modifiers: ['primary'] },
        'web:macos': { code: 'Comma', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'Comma', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable', 'terminal'], modals: ['settings'],
      resolve: ({ modal }) => {
        if (modal !== null && modal !== 'settings') return { status: 'blocked', reason: 'modal' }
        return { status: 'handled', run: () => {
          if (modal === 'settings') closeTopModal(document)
          else shellInstance.actions.open()
        } }
      },
    })

    // The sidebar keeps only the launch chrome; the panel lives at the stable
    // root surface below, outside the mode-swapped sidebar column/drawer.
    const disposeTrigger = ctx.slots.inject('sidebar.settings', () => ctx.slots.register({
      name: 'sidebar.settings',
      locale: NS,
      store: shellStore,
      children: {
        'settings.launcher': { kind: 'single', scope: 'root' },
        'settings.notice': { kind: 'single', scope: 'root' },
        'settings.trigger': { kind: 'single', scope: 'root' },
      },
      inject: shellInjected,
    }, SettingsTriggerSlot))

    // One SettingsRoot surface for both desktop and compact. AppFrame renders
    // this slot at the frame root, outside the conditional sidebar/drawer, so a
    // layout-mode switch cannot remount the dialog or its mounted section.
    const disposeSurface = ctx.slots.inject('settings.surface', () => ctx.slots.register({
      name: 'settings.surface',
      locale: NS,
      store: shellStore,
      children: {
        'settings.header': { kind: 'single', scope: 'root' },
        'settings.action': { kind: 'list', scope: 'root' },
        'settings.close': { kind: 'single', scope: 'root' },
        'settings.section.icon': { kind: 'list', scope: 'root', inline: true },
        'settings.onboarding': { kind: 'list', scope: 'root' },
      },
      inject: shellInjected,
    }, SettingsSurfaceSlot))

    return () => {
      closeSettingsPanel = () => {}
      disposeCommand()
      disposeTrigger()
      disposeSurface()
    }
  })

  ctx.slots.inject('settings.trigger', () =>
    ctx.slots.register({ name: 'settings.trigger', locale: NS }, TriggerContent))
  ctx.slots.inject('settings.header', () =>
    ctx.slots.register({ name: 'settings.header', locale: NS }, HeaderContent))
  if (documentInjected !== undefined) {
    ctx.slots.inject('settings.action', () => ctx.slots.register({
      name: 'settings.action',
      id: 'open-document',
      order: 0,
      locale: NS,
      inject: documentInjected,
    }, SettingsDocumentAction))
  }
  ctx.slots.inject('settings.close', () =>
    ctx.slots.register({ name: 'settings.close', locale: NS }, CloseLabel))
  // Every surface that shows a settings page renders it through this Factory, which declares `settings.section`.
  ctx.slots.registerFactory({
    name: 'settings.section.view', scope: 'root',
    children: { 'settings.section': { kind: 'list', scope: 'root' } },
  }, SettingsSectionView)
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'general',
    order: 0,
    label: () => t('general.nav'),
    locale: NS,
    children: { 'settings.general.item': { kind: 'list', scope: 'root' } },
  }, GeneralSection))
  // The page's module system applies no plugin update from another Host release; this dialog offers the reload.
  const releasePromptInjected = (): HostReleasePromptInjected => ({
    dismissRelease: () => { ctx.modules.entries.dismissRelease() },
    reloadPage: () => { reloadForNewRelease() },
    hooks: { releaseChange: ctx.modules.entries.releaseChange },
  })
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'host-release-change', locale: NS, inject: releasePromptInjected,
  }, HostReleasePrompt))
}
