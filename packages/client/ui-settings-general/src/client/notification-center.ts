/**
 * Turn-end notification engine: subscribes to the Host's forwarded
 * `api-session/turn-end` signal, resolves the agent display name and short
 * body from live session/preset/role/model sources, dedupes per
 * (session, turn) across reconnects and reloads, suppresses notifications the
 * focused tab already shows, and lets one tab per browser raise them.
 */
import {
  NotificationDedupe, NotificationLeader, formatModelLabel, notificationBody, notificationTag,
  notificationTitle, resolvePresetDisplayName, resolveSubagentDisplayName, shouldNotify,
  type KeyValueStorage, type ModelCatalogGroup, type ModelSelectionRef, type NotificationPermissionState,
  type NotificationPreferences, type NotificationTranslate, type PresetNameSource, type RoleNameSource,
  type TurnOutcome,
} from './notifications.ts'

/** One ended turn observed from the Host. */
export interface NotificationTurnEvent {
  readonly sessionId: string
  readonly turn: number
  readonly outcome: TurnOutcome
}

/** Session facts read at notification time; absent fields simply shorten the body. */
export interface TurnSessionFacts {
  readonly sessionId: string
  readonly title?: string | undefined
  readonly displayTitle?: string | undefined
  readonly parentId?: string | undefined
  readonly isSubagent: boolean
  readonly preset?: string | null | undefined
  readonly subagentLabel?: string | undefined
  readonly model?: ModelSelectionRef | null | undefined
}

/** Notification payload passed to the browser sink or a test double. */
export interface ShownNotification {
  readonly title: string
  readonly body: string
  readonly tag: string
  readonly sessionId: string
  readonly turn: number
  readonly outcome: TurnOutcome
}

/** Injected sources and sinks the center reads on each turn end. */
export interface NotificationCenterDeps {
  /** Subscribe to live turn-end events; returns the disposer. */
  subscribe(listener: (event: NotificationTurnEvent) => void): () => void
  preferences(): NotificationPreferences
  permission(): NotificationPermissionState
  session(sessionId: string): TurnSessionFacts | undefined
  parentTitle(parentId: string): string | undefined
  presets(): readonly PresetNameSource[]
  roles(): readonly RoleNameSource[]
  catalogGroups(): readonly ModelCatalogGroup[] | undefined
  currentMainSessionId(): string | undefined
  visibleAndFocused(): boolean
  translate(): NotificationTranslate
  show(notification: ShownNotification): void
  focusWindow(): void
  openSession(sessionId: string): void
  dedupe: NotificationDedupe
  leader: NotificationLeader
}

/**
 * In-memory storage fallback when localStorage is unavailable.
 * @returns a fresh process-memory key-value store.
 */
export function memoryStorage(): KeyValueStorage {
  const values = new Map<string, string>()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}

/**
 * Browser storage when available, otherwise a process-memory substitute.
 * @param candidate - optional storage accessor (tests pass a fake).
 * @returns usable key-value storage.
 */
export function notificationStorage(candidate?: () => KeyValueStorage | undefined): KeyValueStorage {
  try {
    const value = candidate?.()
    if (value !== undefined) return value
  } catch {
    // Access can throw in sandboxed contexts; fall back to memory.
  }
  return memoryStorage()
}

/** Live notification engine over injected sources. */
export class NotificationCenter {
  private disposed = false
  private readonly unsubscribe: () => void

  /**
   * @param deps - live sources, decision inputs, and browser sinks.
   */
  constructor(private readonly deps: NotificationCenterDeps) {
    this.unsubscribe = deps.subscribe((event) => { this.handleTurnEnd(event) })
  }

  /** Stop observing turn ends. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.deps.leader.release()
  }

  /**
   * Evaluate one live turn-end event and notify when useful.
   * @param event - ended session, turn number, and terminal outcome.
   */
  handleTurnEnd(event: NotificationTurnEvent): void {
    if (this.disposed) return
    const { sessionId, turn, outcome } = event
    if (this.deps.dedupe.has(sessionId, turn)) return
    const facts = this.deps.session(sessionId)
    const isSubagent = facts?.isSubagent === true
    const preferences = this.deps.preferences()
    const permission = this.deps.permission()
    const mainSession = this.deps.currentMainSessionId()
    const viewingSession = this.deps.visibleAndFocused() && mainSession === sessionId
    // Every observed live turn is recorded before any policy skip so a replayed
    // or duplicated stream cannot surface an old completion later.
    this.deps.dedupe.mark(sessionId, turn)
    if (!shouldNotify({ preferences, permission, outcome, isSubagent, viewingSession, duplicate: false })) return
    if (!this.deps.leader.isLeader()) return
    const translate = this.deps.translate()
    const agentName = isSubagent
      ? resolveSubagentDisplayName(
        { label: facts.subagentLabel, title: facts.displayTitle ?? facts.title },
        this.deps.roles(),
        translate('notification.fallbackSubagent'),
      )
      : resolvePresetDisplayName(facts?.preset, this.deps.presets(), translate('notification.fallbackAgent'))
    const sessionTitle = facts?.displayTitle?.trim() || facts?.title?.trim() || sessionId
    const parentTitle = facts?.parentId === undefined ? undefined : this.deps.parentTitle(facts.parentId)
    const modelLabel = formatModelLabel(facts?.model, this.deps.catalogGroups())
    this.deps.show({
      title: notificationTitle(agentName, outcome, translate),
      body: notificationBody({ outcome, agentName, isSubagent, sessionTitle, parentTitle, modelLabel }, translate),
      tag: notificationTag(sessionId, turn),
      sessionId,
      turn,
      outcome,
    })
  }

  /**
   * Handle a notification click: focus the window and open its session.
   * @param sessionId - Session the notification belongs to.
   */
  activate(sessionId: string): void {
    this.deps.focusWindow()
    this.deps.openSession(sessionId)
  }
}
