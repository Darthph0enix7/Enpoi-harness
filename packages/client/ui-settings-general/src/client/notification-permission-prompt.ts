/**
 * Desktop-notification permission prompt: while notifications are enabled but
 * the browser permission is still 'default' (never asked, or reverted by the
 * browser after a restart), the next user gesture anywhere requests permission
 * once and a dismissible shell chip offers an explicit Allow action. A denied
 * browser block is never re-asked; turning the preference off silences the
 * prompt. A transition back to 'default' re-arms both the one-shot gesture ask
 * and the chip after a dismissal until the next reload or revert.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { NotificationPermissionState } from './notifications.ts'

/** React-free snapshot rendered by the shell permission chip. */
export interface NotificationPermissionPromptState {
  /** Whether the dismissible chip should be shown. */
  readonly visible: boolean
  /** Current browser permission state. */
  readonly permission: NotificationPermissionState
  /** Whether desktop notifications are enabled in preferences. */
  readonly enabled: boolean
}

/** Live preference, permission, activation, and focus sources for the prompt. */
export interface NotificationPermissionPromptDeps {
  /** Whether the desktop-notification preference is currently enabled. */
  enabled(): boolean
  /** Current browser permission state, read live. */
  permission(): NotificationPermissionState
  /** Request user permission from the current activation gesture. */
  request(): Promise<NotificationPermissionState>
  /** Observe preference/permission changes (e.g. focus and visibility re-checks). */
  subscribe(listener: () => void): () => void
  /** Observe user activation gestures anywhere in the app. */
  gestures(listener: () => void): () => void
}

/**
 * One-shot gesture permission ask plus the dismissible chip state. The prompt
 * asks at most once per initial load or reversion to 'default'; explicit Allow
 * presses and re-armed epochs can ask again without spamming.
 */
export class NotificationPermissionPrompt {
  /** Stable observable snapshot for the shell chip. */
  readonly store: SnapshotStore<NotificationPermissionPromptState>
  private readonly disposers: (() => void)[] = []
  private previousPermission: NotificationPermissionState
  private dismissed = false
  private autoAsked = false
  private requestInFlight: Promise<NotificationPermissionState> | undefined

  /**
   * @param deps - live preference, permission, gesture, and focus sources.
   */
  constructor(private readonly deps: NotificationPermissionPromptDeps) {
    this.previousPermission = deps.permission()
    this.store = createSnapshotStore(this.snapshot())
    this.disposers.push(deps.subscribe(() => { this.refresh() }))
    this.disposers.push(deps.gestures(() => { this.gesture() }))
  }

  /** Stop observing preferences, permission, and user gestures. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  /**
   * Re-read live permission, re-arming the ask when it has fallen back to
   * 'default' from another state, and publish chip visibility.
   */
  refresh(): void {
    const permission = this.deps.permission()
    if (permission === 'default' && this.previousPermission !== 'default') {
      this.autoAsked = false
      this.dismissed = false
    }
    this.previousPermission = permission
    this.publish()
  }

  /**
   * Explicit Allow action from the chip: request permission while it is still
   * 'default'. Deduplicated against an in-flight gesture request.
   */
  async allow(): Promise<void> {
    if (!this.deps.enabled()) return
    const permission = this.deps.permission()
    if (permission !== 'default') {
      this.previousPermission = permission
      this.publish()
      return
    }
    // This explicit request resolves the current default epoch; a later
    // refresh must not mistake the pending request for an unseen transition.
    this.previousPermission = 'default'
    this.applyResult(await this.requestOnce())
  }

  /** Hide the chip until reload or the next reversion back to 'default'. */
  dismiss(): void {
    this.dismissed = true
    this.publish()
  }

  private gesture(): void {
    if (this.autoAsked || this.requestInFlight !== undefined) return
    if (!this.deps.enabled()) return
    if (this.deps.permission() !== 'default') return
    this.previousPermission = 'default'
    this.autoAsked = true
    void this.requestOnce().then((result) => { this.applyResult(result) })
  }

  private requestOnce(): Promise<NotificationPermissionState> {
    if (this.requestInFlight !== undefined) return this.requestInFlight
    const pending = this.deps.request().finally(() => {
      if (this.requestInFlight === pending) this.requestInFlight = undefined
    })
    this.requestInFlight = pending
    return pending
  }

  private applyResult(permission: NotificationPermissionState): void {
    this.previousPermission = permission
    this.publish()
  }

  private snapshot(): NotificationPermissionPromptState {
    const permission = this.deps.permission()
    const enabled = this.deps.enabled()
    return {
      visible: enabled && permission === 'default' && !this.dismissed,
      permission,
      enabled,
    }
  }

  private publish(): void {
    const next = this.snapshot()
    const current = this.store.getSnapshot()
    if (current.visible === next.visible
      && current.permission === next.permission
      && current.enabled === next.enabled) return
    this.store.set(next)
  }
}
