/** Remote connection settings registration; invitation credentials stay in this plugin's memory. */
import { createElement, useSyncExternalStore } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { Context } from '@deepseek-ai/cordis'
import remoteConnectionRemote from '@deepseek-ai/dsh-client-remote-connection/remote'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { RemoteConnectionController } from './remote-connection-controller.ts'
import { LoginLinkController } from './login-link-controller.ts'
import { LoginLinkToast } from './LoginLinkToast.tsx'
import { ConnectionsPanel } from './ConnectionsPanel.tsx'
import { ConnectionsController, type ConnectionsApi, ConnectionsPairsController } from './connections-controller.ts'
import { RemoteConnectionSettings } from './RemoteConnectionSettings.tsx'
import { PairingApproval } from './pairing-approval.ts'
import { ConnectionsPendingToast } from './ConnectionsPendingToast.tsx'
import { ConnectionsSyncController, type ConnectionsSyncApi } from './sync-controller.ts'
import { ConnectionsDevices } from './ConnectionsDevices.tsx'
import { httpPeerAdmin } from './peer-admin.ts'
import { StickAccessController, type LlmSharedApi } from './stick-access-controller.ts'
import { StickAccessDevices } from './StickAccessDevices.tsx'
import { StickAccessPendingToast } from './StickAccessPendingToast.tsx'
import { StickAccessStickController } from './stick-access-stick-controller.ts'
import { StickAccessStickSection } from './StickAccessStickSection.tsx'
import { StickFinishAction } from './StickFinishAction.tsx'
import { StickAccessApprovalOverlay } from './StickAccessApprovalOverlay.tsx'
import { StickSharingController } from './stick-sharing-controller.ts'
import { StickSharingDevices } from './StickSharingDevices.tsx'
import { StickSharingStickController } from './stick-sharing-stick-controller.ts'
import { StickSharingSection } from './StickSharingSection.tsx'
import { HttpPeerApprovalsApi, PeerApprovalsController } from './peer-approvals-controller.ts'
import { PeerApprovalsOverlay } from './PeerApprovalsOverlay.tsx'
import { de as stickDe, en as stickEn, es as stickEs, fr as stickFr, ja as stickJa, pt as stickPt, ru as stickRu, zh as stickZh } from './stick-access-locales.ts'
import { de as sharingDe, en as sharingEn, es as sharingEs, fr as sharingFr, ja as sharingJa, pt as sharingPt, ru as sharingRu, zh as sharingZh } from './stick-sharing-locales.ts'
import { de as connectionsDe, en as connectionsEn, es as connectionsEs, fr as connectionsFr, ja as connectionsJa, pt as connectionsPt, ru as connectionsRu, zh as connectionsZh, type ConnectionsLocaleKey } from './connections-locales.ts'
import { requestsResource } from './pairing-resource.ts'
import { PairingToast, type PairingInjected } from './PairingRequests.tsx'
import { en, zh, ja, es, fr, de, ru, pt, type RemoteConnectionLocaleKey } from './locales.ts'

export type { RemoteConnectionContentProps, RemoteConnectionExtensionProps } from './slots.ts'
export type { RemoteConnectionState } from './remote-connection-controller.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Remote connection settings copy. */
    remoteConnection: RemoteConnectionLocaleKey
    /** Paired-device panel copy. */
    connections: ConnectionsLocaleKey
  }
}

/** Services consumed by the settings registration. */
export const inject = ['slots', 'locale', 'remote', 'remote.connections', 'remoteAccess', 'resources']

/**
 * Mount the Remote and register the browser settings section and polling.
 * @param ctx - Browser context providing the settings slot and authenticated Remote.
 * @returns After the generated service and any browser settings registrations are ready.
 */
export async function apply(ctx: Context): Promise<void> {
  // Set by the USB stick's launcher in the page head, so it is known before anything mounts.
  const stick = '__enpoiStick' in globalThis
  await ctx.remote.$mount(remoteConnectionRemote)
  if ('dshDesktop' in globalThis) return
  ctx.effect(() => ctx.locale.register('remoteConnection', { en, zh, ja, es, fr, de, ru, pt }), 'remote-connection: dictionaries')
  ctx.effect(() => ctx.locale.register('connections', {
    en: connectionsEn, zh: connectionsZh, ja: connectionsJa, es: connectionsEs,
    fr: connectionsFr, de: connectionsDe, ru: connectionsRu, pt: connectionsPt,
  }), 'connections: dictionaries')
  ctx.effect(() => ctx.locale.register('stickAccess', {
    en: stickEn, zh: stickZh, ja: stickJa, es: stickEs,
    fr: stickFr, de: stickDe, ru: stickRu, pt: stickPt,
  }), 'stick-access: dictionaries')
  ctx.effect(() => ctx.locale.register('stickSharing', {
    en: sharingEn, zh: sharingZh, ja: sharingJa, es: sharingEs,
    fr: sharingFr, de: sharingDe, ru: sharingRu, pt: sharingPt,
  }), 'stick-sharing: dictionaries')
  const t = ctx.locale.bind('remoteConnection')
  const pairs = new ConnectionsPairsController()
  // True while the stick overlay is mounted, so the peer overlay stays hidden
  // regardless of which remote namespace mounts first.
  const stickOverlayPresent = createSnapshotStore(false)
  // The Session currently open in the main pane, so the peer overlay can hide
  // the duplicate card for that chat's own local ask.
  const currentSessionId = createSnapshotStore<string | undefined>(undefined)
  ctx.inject(['uiSession'], (scope) => {
    const uiSession = (scope as unknown as {
      uiSession?: {
        readonly adapter?: {
          readonly current?: {
            getSnapshot?: () => { readonly key?: string }
            subscribe?: (listener: () => void) => () => void
          }
        }
      }
    }).uiSession
    const current = uiSession?.adapter?.current
    if (current === undefined) return
    const update = (): void => { currentSessionId.set(current.getSnapshot?.().key) }
    update()
    scope.effect(() => current.subscribe?.(update) ?? (() => {}), 'peer-approvals: current session')
  })
  const pairsFace = pairs.inject()
  ctx.inject(['remote.remoteConnection', 'remote.connections'], (scope) => {
    const controller = new RemoteConnectionController(scope.remote.remoteConnection)
    const connectionsApi = lazyConnections(() => (scope.remote as unknown as { connections?: ConnectionsApi }).connections)
    const syncApi = lazySync(() => (scope.remote as unknown as { connections?: ConnectionsSyncApi }).connections)
    const sync = new ConnectionsSyncController(syncApi)
    const device = new ConnectionsController(connectionsApi ?? { status: async () => ({ ok: false, error: { code: 'connections/unavailable', message: 'unavailable' } } as never), setRemote: async () => ({ ok: false, error: { code: 'connections/unavailable', message: 'unavailable' } } as never) }, true)
    let loginAddress: string | null = null
    const link = new LoginLinkController(scope.remote.remoteConnection, writeClipboard,
      () => controller.store.getSnapshot().deployment?.url ?? null,
      () => loginAddress !== null)
    const pairing = requestsResource(scope.remote.remoteConnection)
    // One Devices card owns pairing AND per-device sync, so every setting
    // sits under the device it belongs to. The Remote switch state disables
    // pairing/sync instead of letting the Host refuse it.
    const syncFace = sync.inject()
    const devicesFace = {
      ...pairsFace,
      ...syncFace,
      load: pairsFace.load,
      dismiss: pairsFace.dismiss,
      loadSync: syncFace.load,
      dismissSync: syncFace.dismiss,
      hooks: { ...pairsFace.hooks, ...syncFace.hooks },
    }
    type DevicesProps = Parameters<typeof ConnectionsDevices>[0]
    const peerAdmin = httpPeerAdmin()
    const DevicesSection = (slotProps: DevicesProps) => {
      const remoteEnabled = useSyncExternalStore(device.store.subscribe, () => device.store.getSnapshot().status?.remote.enabled === true)
      return createElement(ConnectionsDevices, { ...slotProps, remoteEnabled, peerAdmin })
    }
    if (!stick) scope.effect(() => scope.slots.inject('settings.connections.pairs', () => scope.slots.register({
      name: 'settings.connections.pairs', id: 'connections-devices', locale: 'connections', inject: () => devicesFace,
    }, DevicesSection)), 'connections: devices slot')
    const approval = new PairingApproval(scope.remote.remoteConnection, id => pairing.confirmed(id))
    const pairingFace = (): PairingInjected => ({
      hooks: { approval: approval.state },
      decide: (id, decision) => approval.decide(id, decision),
      dismiss: () => { approval.dismiss() },
    })
    const invitationFace = controller.inject()
    const deviceFace = device.inject()
    const linkFace = link.inject()
    const approvalFace = pairingFace()
    const face = {
      ...invitationFace, ...linkFace, ...approvalFace, ...deviceFace, ...pairsFace,
      hooks: { ...invitationFace.hooks, ...linkFace.hooks, ...approvalFace.hooks, ...deviceFace.hooks, ...pairsFace.hooks },
    }
    // The sync section used to never start its poll, so a freshly accepted
    // pair only appeared after a full page reload. Start it here and reload it
    // whenever the pair list changes (pair-accepted, remove, rename, re-key).
    scope.effect(() => () => { controller.dispose(); device.dispose(); sync.dispose() }, 'remote-connection: invitation lifetime')
    if (!stick) scope.effect(() => pairsFace.hooks.pairs.subscribe(() => { void sync.load() }), 'connections: sync follows pairs')
    // The pair list has no Host push event yet; a short poll makes an accepted
    // join appear on the joiner without a page reload (and surfaces a new
    // pending request on the inviter while the section stays open).
    if (!stick) scope.effect(() => {
      const timer = setInterval(() => { void pairs.load() }, 3_000)
      return () => clearInterval(timer)
    }, 'connections: pairs poll')
    scope.effect(() => () => link.dispose(), 'remote-connection: login link')
    if (!stick) scope.effect(() => controller.store.subscribe(() => {
      const deployment = controller.store.getSnapshot().deployment
      const address = deployment?.loginUrlAllowed ? deployment.url : null
      if (address === loginAddress) return
      loginAddress = address
      link.invalidate()
      if (address !== null) void link.load()
    }), 'remote-connection: login address')
    if (!stick) scope.on('connection/reset', () => { void controller.reconnect(); device.onConnectionReset() })
    scope.slots.inject('settings.section', () => scope.slots.register({
      name: 'settings.section', id: 'connections', order: 25,
      label: () => t('connectionsTitle'),
      inject: () => ({ onLeave: () => { link.resetCopyWarning() } }),
      children: {
        'settings.remoteConnection.content': { kind: 'single', scope: 'root', inject: face },
        'settings.remoteConnection.extensions': { kind: 'list', scope: 'root', inject: face },
        'settings.connections.pairs': { kind: 'list', scope: 'root', inject: devicesFace },
        'settings.connections.sync': { kind: 'list', scope: 'root', inject: syncFace },
      },
    }, RemoteConnectionSettings))
    if (!stick) {
      scope.slots.inject('settings.remoteConnection.content', () => scope.slots.register({
        name: 'settings.remoteConnection.content', locale: 'remoteConnection',
      }, ConnectionsPanel))
      scope.slots.inject('shell.overlay', () => scope.slots.register({
        name: 'shell.overlay', id: 'remote-connection-copy', locale: 'remoteConnection', inject: () => linkFace,
      }, LoginLinkToast))
    }
    if (!stick) scope.remoteAccess.whenAccess('remoteConnection/pairingRequests', function* () {
      approval.activate()
      yield () => { approval.dispose() }
      yield scope.resources.register(pairing.provider)
      yield scope.slots.inject('shell.overlay', () => scope.slots.register({
        name: 'shell.overlay', id: 'remote-connection-pairing-notice', locale: 'remoteConnection', inject: pairingFace,
      }, PairingToast))
      yield scope.slots.inject('shell.overlay', () => scope.slots.register({
        name: 'shell.overlay', id: 'connections-pending-toast', locale: 'remoteConnection', inject: () => pairsFace,
      }, ConnectionsPendingToast))
    })
    if (!stick) void controller.load()
    // The Sync section starts its own poll when it mounts (see
    // ConnectionsSyncController.load). Starting it at boot polled six
    // endpoints every 12 s for users who never open Connections.
    // Live progress comes from the Host event bus; the controller's timer is
    // the fallback when an event is dropped (reconnect, slow consumer).
    if (!stick) scope.effect(() => scope.remote.$on('connections/sync-progress', (event) => { sync.consumeProgress(event) }), 'connections: sync progress')
  })
  if (!stick) ctx.inject(['remote.stickAccess'], (scope) => {
    // Optional, so read by name: property access needs a declared injection.
    const modelsApi = (): LlmSharedApi | undefined => scope.get('remote.llmShared') as LlmSharedApi | undefined
    const controller = new StickAccessController(scope.remote.stickAccess, modelsApi)
    const face = controller.inject()
    scope.inject(['remote.llmShared'], () => { void controller.loadPermissions() })
    scope.remoteAccess.whenAccess('stickAccess/status', function* () {
      yield scope.remote.$on('stick-access/changed', (event) => { controller.consumeEvent(event) })
      yield scope.remote.$on('llm-shared/changed', (event) => { controller.consumeModelEvent(event) })
      // Events sent while the page was disconnected are lost, so read again.
      yield scope.on('connection/reset', () => { void controller.load() })
      yield scope.slots.inject('settings.connections.pairs', () => scope.slots.register({
        name: 'settings.connections.pairs', id: 'stick-access-devices', order: 20, locale: 'stickAccess', inject: () => face,
      }, StickAccessDevices))
      yield scope.slots.inject('shell.overlay', () => scope.slots.register({
        name: 'shell.overlay', id: 'stick-access-pending-toast', locale: 'stickAccess', inject: () => face,
      }, StickAccessPendingToast))
      void controller.load()
    })
  })
  ctx.inject(['remote.llmShared'], (scope) => {
    const controller = new StickSharingController(scope.remote.llmShared)
    const face = controller.inject()
    scope.remoteAccess.whenAccess('llmShared/getSharingStatus', function* () {
      yield scope.remote.$on('llm-shared/changed', (event) => { controller.consumeEvent(event) })
      yield scope.on('connection/reset', () => { void controller.load() })
      yield scope.slots.inject('settings.connections.pairs', () => scope.slots.register({
        name: 'settings.connections.pairs', id: 'stick-sharing-devices', order: 21, locale: 'stickSharing', inject: () => face,
      }, StickSharingDevices))
      void controller.load()
    })
  })
  ctx.inject(['remote.llmSharedStick'], (scope) => {
    const controller = new StickSharingStickController(scope.remote.llmSharedStick)
    const face = controller.inject()
    scope.remoteAccess.whenAccess('llmSharedStick/state', function* () {
      yield scope.on('connection/reset', () => { void controller.load() })
      yield scope.slots.inject('settings.connections.pairs', () => scope.slots.register({
        name: 'settings.connections.pairs', id: 'stick-sharing-stick', order: 21, locale: 'stickSharing', inject: () => face,
      }, StickSharingSection))
      void controller.load()
    })
  })
  let stickOverlayToken = 0
  ctx.inject(['remote.stickAccessStick'], (scope) => {
    const token = ++stickOverlayToken
    const controller = new StickAccessStickController(scope.remote.stickAccessStick)
    const face = controller.inject()
    // Hide the peer overlay only while the stick overlay is actually showing
    // something, not merely because the stick namespace is mounted.
    scope.effect(() => {
      const update = (): void => {
        if (token !== stickOverlayToken) return
        const state = controller.store.getSnapshot()
        stickOverlayPresent.set(state.phase !== 'absent' && (state.approvals.length > 0 || state.approvalNotice !== null))
      }
      update()
      const unsubscribe = controller.store.subscribe(update)
      return () => { unsubscribe(); if (token === stickOverlayToken) stickOverlayPresent.set(false) }
    }, 'stick-access: overlay presence')
    scope.remoteAccess.whenAccess('stickAccessStick/state', function* () {
      yield scope.remote.$on('stick-access/approval-changed', (event) => { controller.consumeApprovals(event.pending) })
      yield scope.on('connection/reset', () => { void controller.load(); void controller.loadApprovals() })
      yield scope.slots.inject('settings.connections.pairs', () => scope.slots.register({
        name: 'settings.connections.pairs', id: 'stick-access-stick', order: 20, locale: 'stickAccess', inject: () => face,
      }, StickAccessStickSection))
      yield scope.slots.inject('shell.overlay', () => scope.slots.register({
        name: 'shell.overlay', id: 'stick-access-approval-overlay', locale: 'stickAccess', inject: () => face,
      }, StickAccessApprovalOverlay))
      yield scope.slots.inject('sidebar.footer.action', () => scope.slots.register({
        name: 'sidebar.footer.action', id: 'stick-access-finish', order: 10, locale: 'stickAccess', inject: () => face,
      }, StickFinishAction))
      void controller.load()
    })
  })
  // The peer Remote is not mounted in the Client assembly (it would nest
  // connections.pairs under the connections namespace), so peer approvals use
  // the Host HTTP seam like the connections settings do.
  const peerApprovals = new PeerApprovalsController(new HttpPeerApprovalsApi())
  const peerApprovalsFace = peerApprovals.inject()
  const peerOverlayFace = { ...peerApprovalsFace, hooks: { ...peerApprovalsFace.hooks, stickOverlayPresent, currentSessionId } }
  ctx.inject(['remote'], (scope) => {
    scope.effect(() => scope.remote.$on('peer-approvals/changed', (event) => { peerApprovals.consumeChanged(event.pending) }), 'peer-approvals: changed')
    scope.effect(() => scope.on('connection/reset', () => { void peerApprovals.load() }), 'peer-approvals: reconnect')
    scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay', id: 'peer-approvals-overlay', locale: 'stickAccess', inject: () => peerOverlayFace,
    }, PeerApprovalsOverlay))
    void peerApprovals.load()
  })
}

/** Resolve the sync half of the `connections` namespace on each call. */
function lazySync(resolve: () => ConnectionsSyncApi | undefined): ConnectionsSyncApi {
  const unavailable = { ok: false as const, error: { code: 'connections/unavailable', message: 'Connections sync is not available from this Host.' } }
  const call = async <T>(run: (api: ConnectionsSyncApi) => Promise<T>): Promise<T> => {
    try {
      const api = resolve()
      if (api === undefined) return unavailable as T
      return await run(api)
    } catch { return unavailable as T }
  }
  return {
    'sync.status': () => call(api => api['sync.status']()),
    'sync.setMode': request => call(api => api['sync.setMode'](request)),
    'sync.setKeys': request => call(api => api['sync.setKeys'](request)),
    'sync.setGrants': request => call(api => api['sync.setGrants'](request)),
    'sync.pin': request => call(api => api['sync.pin'](request)),
    'sync.unpin': request => call(api => api['sync.unpin'](request)),
    'sync.pins': () => call(api => api['sync.pins']()),
    'sync.conflicts': request => call(api => api['sync.conflicts'](request)),
    'sync.resolve': request => call(api => api['sync.resolve'](request)),
    'sync.pending': request => call(api => api['sync.pending'](request)),
    'sync.applyDeletion': request => call(api => api['sync.applyDeletion'](request)),
    'sync.keepDeletion': request => call(api => api['sync.keepDeletion'](request)),
    'sync.setAutoApplyDeletions': request => call(api => api['sync.setAutoApplyDeletions'](request)),
    'sync.cancel': request => call(api => api['sync.cancel'](request)),
    'sync.pendingFor': request => call(api => api['sync.pendingFor'](request)),
    'sync.report': request => call(api => api['sync.report'](request)),
    'sync.now': request => call(api => api['sync.now'](request)),
    'sync.log': () => call(api => api['sync.log']()),
    'sync.setup': request => call(async (api) => {
      const setup = api['sync.setup']
      if (setup === undefined) return { ok: false as const, error: { code: 'connections/unavailable', message: 'Initial sync needs a newer Host.' } } as never
      return await setup.call(api, request)
    }),
  }
}

/** Resolve the `connections` namespace on each call; the remotes assembly may mount it after this package. */
function lazyConnections(resolve: () => ConnectionsApi | undefined): ConnectionsApi {
  const unavailable = { ok: false as const, error: { code: 'connections/unavailable', message: 'Connections is not available from this Host.' } }
  // The pairs panel already talks to the gateway over this exact envelope.
  // Using it here too means a client assembly that never mounts the typed
  // namespace still renders the switch and status instead of an error card.
  const viaHttp = async (endpoint: string, args: Record<string, unknown>): Promise<unknown> => {
    if (typeof fetch !== 'function' || typeof document === 'undefined') return unavailable
    try {
      const url = new URL(`api/${endpoint}`, document.baseURI)
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: globalThis.crypto.randomUUID(),
          method: endpoint,
          payload: { args },
        }),
      })
      if (!response.ok) return unavailable
      const body = await response.json() as { result?: unknown }
      return body.result ?? unavailable
    } catch {
      return unavailable
    }
  }
  const call = async (
    endpoint: string,
    args: Record<string, unknown>,
    run: (api: ConnectionsApi) => Promise<unknown>,
  ): Promise<unknown> => {
    try {
      const api = resolve()
      if (api !== undefined) {
        const result = await run(api) as { ok?: boolean; error?: { code?: string } }
        if (result?.ok !== false || result.error?.code !== 'connections/unavailable') return result
      }
    } catch {
      // The typed namespace failed; the HTTP seam is the fallback.
    }
    return await viaHttp(endpoint, args)
  }
  return {
    status: async () => await call('connections/status', {}, api => api.status()) as never,
    setRemote: async (enabled: boolean) =>
      await call('connections/setRemote', { enabled }, api => api.setRemote(enabled)) as never,
  }
}
