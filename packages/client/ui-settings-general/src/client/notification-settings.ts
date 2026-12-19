/**
 * Notification preference and permission state shared by the General settings
 * row and the notification engine. Preferences ride the Host-synced
 * `ui-settings-general` Config section; browser permission is read live and
 * requested only from the row's explicit user gesture.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  NOTIFICATION_FIELDS, notificationPreferencesOf,
  type NotificationConfigFields, type NotificationPermissionState, type NotificationPreferences,
} from './notifications.ts'

/** Minimal config-form face the controller reads and writes. */
export interface NotificationConfigSource {
  getSnapshot(): { readonly value?: NotificationConfigFields | undefined }
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
}

/** Permission access and change notifications supplied by the browser half. */
export interface NotificationPermissionSource {
  get(): NotificationPermissionState
  request(): Promise<NotificationPermissionState>
  subscribe(changed: () => void): () => void
}

/** React-free snapshot rendered by the settings row. */
export interface NotificationSettingsState {
  readonly preferences: NotificationPreferences
  readonly permission: NotificationPermissionState
  /** Master switch effective in the browser: enabled and browser permission granted. */
  readonly effectiveEnabled: boolean
}

/**
 * Settings controller: mirrors preferences and permission into one stable
 * snapshot, gates the master switch on browser permission, and persists each
 * toggle through the shared Config form.
 */
export class NotificationSettingsController {
  /** Stable observable snapshot for the settings row. */
  readonly store: SnapshotStore<NotificationSettingsState>
  private readonly disposers: (() => void)[] = []

  /**
   * @param config - the `ui-settings-general` Config form.
   * @param permission - browser permission reader/requester.
   */
  constructor(
    private readonly config: NotificationConfigSource,
    private readonly permission: NotificationPermissionSource,
  ) {
    this.store = createSnapshotStore(this.snapshot())
    this.disposers.push(config.subscribe(() => { this.publish() }))
    this.disposers.push(permission.subscribe(() => { this.publish() }))
  }

  /** Stop observing preference and permission changes. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  /** Re-read the current sources into the published snapshot. */
  refresh(): void {
    this.publish()
  }

  /**
   * Toggle the master switch. Enabling requests permission only from this
   * user gesture; denial or an unsupported browser leaves the switch off.
   * @param enabled - requested switch state.
   */
  async setEnabled(enabled: boolean): Promise<void> {
    if (enabled) {
      if (this.permission.get() === 'default') {
        const result = await this.permission.request()
        this.publish()
        if (result !== 'granted') return
      } else if (this.permission.get() !== 'granted') {
        this.publish()
        return
      }
    }
    await this.write(NOTIFICATION_FIELDS.enabled, enabled)
  }

  /**
   * Persist one secondary preference toggle.
   * @param field - preference key excluding the master switch.
   * @param value - requested value.
   */
  async setOption(field: Exclude<keyof NotificationPreferences, 'enabled'>, value: boolean): Promise<void> {
    await this.write(NOTIFICATION_FIELDS[field], value)
  }

  private async write(field: string, value: boolean): Promise<void> {
    const accepted = await this.config.set(field, value)
    this.publish()
    if (!accepted) throw new Error(`desktop notification preference "${field}" was not accepted`)
  }

  private snapshot(): NotificationSettingsState {
    const preferences = notificationPreferencesOf(this.config.getSnapshot().value)
    const permission = this.permission.get()
    return { preferences, permission, effectiveEnabled: preferences.enabled && permission === 'granted' }
  }

  private publish(): void {
    const next = this.snapshot()
    const current = this.store.getSnapshot()
    if (sameState(current, next)) return
    this.store.set(next)
  }
}

function sameState(left: NotificationSettingsState, right: NotificationSettingsState): boolean {
  return left.permission === right.permission
    && left.effectiveEnabled === right.effectiveEnabled
    && left.preferences.enabled === right.preferences.enabled
    && left.preferences.includeSubagents === right.preferences.includeSubagents
    && left.preferences.notifyWhenFocused === right.preferences.notifyWhenFocused
    && left.preferences.notifyOnFailures === right.preferences.notifyOnFailures
    && left.preferences.includeContextSummaries === right.preferences.includeContextSummaries
    && left.preferences.includeApprovals === right.preferences.includeApprovals
    && left.preferences.includeQuota === right.preferences.includeQuota
}
