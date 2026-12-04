/** Replaceable and additive settings content sharing plugin-owned login state. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SettingsSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { RemoteConnectionFace } from './remote-connection-controller.ts'
import type { LoginLinkFace } from './login-link-controller.ts'
import type { PairingInjected } from './PairingRequests.tsx'
import type { ConnectionsFace, ConnectionsPairsFace } from './connections-controller.ts'
import type { ConnectionsSyncFace } from './sync-controller.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * Complete Remote connection panel with QR, login-link, and pairing approval state.
     * Receives invitation and login-link selectors, their actions, and close().
     * useApproval(selector) exposes owner-access availability and decision outcomes; decide() and dismiss() manage them.
     * Replacing this panel hides all default sections; unloading restores their current state.
     */
    'settings.remoteConnection.content': {
      kind: 'single'
      scope: 'root'
      owner: SettingsSectionOwnerProps
      inject: RemoteConnectionFace & LoginLinkFace & PairingInjected & ConnectionsFace & ConnectionsPairsFace
    }
    /**
     * Additional options rendered after the active Remote connection panel.
     * Entries share its invitation, login-link, and owner-gated pairing state, actions, and close().
     * Replacing the panel does not replace these independently ordered entries.
     */
    'settings.remoteConnection.extensions': {
      kind: 'list'
      scope: 'root'
      owner: SettingsSectionOwnerProps
      inject: RemoteConnectionFace & LoginLinkFace & PairingInjected & ConnectionsFace & ConnectionsPairsFace
    }
    /**
     * Paired-device panel for the Connections page. The Connections page
     * renders this seat under the this-device card.
     */
    'settings.connections.pairs': {
      kind: 'list'
      scope: 'root'
      owner: SettingsSectionOwnerProps
      inject: ConnectionsPairsFace
    }
    /**
     * Selective-sync panel for the Connections page. Rendered after the
     * paired-device panel; owns the per-pair category matrix, keys toggle,
     * pins, conflicts, pending deletions, sync now, and the log.
     */
    'settings.connections.sync': {
      kind: 'list'
      scope: 'root'
      owner: SettingsSectionOwnerProps
      inject: ConnectionsSyncFace
    }
  }
}

/** Settings close action and shared QR, login-link, and owner-gated pairing state/actions supplied to every panel. */
export type RemoteConnectionContentProps = PropsRuntime<'settings.remoteConnection.content'>

/** Shared login and owner-gated pairing state, actions, and settings close action supplied to appended options. */
export type RemoteConnectionExtensionProps = PropsRuntime<'settings.remoteConnection.extensions'>

/** Props for the paired-device panel (also used by a p1 Connections page). */
export type ConnectionsPairsProps = PropsRuntime<'settings.connections.pairs'>
