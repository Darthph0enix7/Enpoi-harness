/**
 * enpoi: the bottom terminal dock's tab inventory. The dock is a second
 * surface over the same upstream terminal controller: its tabs are ordinary
 * `webTerminals` views keyed by this store, so processes, bindings, screen
 * recovery and idle reclamation stay the controller's business. Only the dock
 * presentation (open, height, which terminal each Session shows) lives here,
 * and only that presentation is persisted; the Host owns the processes.
 */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One dock terminal occurrence. */
export interface DockTab {
  /** Stable view key inside its Session. */
  readonly key: string
  /** Globally unique content identity; the controller's binding key. */
  readonly contentId: string
  /** Display title before the Host reports one. */
  readonly title: string
}

/** One Session's dock tabs and the one it shows. */
export interface DockSessionState {
  readonly tabs: readonly DockTab[]
  readonly active: string | undefined
}

/** Everything the dock surface reads. */
export interface TerminalDockState {
  readonly open: boolean
  readonly height: number
  readonly bySession: Readonly<Record<string, DockSessionState>>
}

/** Window event the rail's bottom-terminal control and shortcuts dispatch. */
export const TERMINAL_DOCK_TOGGLE_EVENT = 'enpoi-toggle-terminal-dock'

/** Persistence key for the dock's presentation. */
const STORAGE_KEY = 'dsh.client.terminal.dock.v1'

/** Default dock height before any drag. */
export const DOCK_HEIGHT_DEFAULT = 260

/** Narrowest height the drag may leave. */
export const DOCK_HEIGHT_MIN = 120

/** Tallest fraction of the viewport the drag may leave. */
export const DOCK_HEIGHT_MAX_RATIO = 0.7

/**
 * Clamp a dock height into its range.
 * @param px - requested height.
 * @param viewportHeight - current viewport height.
 * @returns the clamped height.
 */
export function clampDockHeight(px: number, viewportHeight: number): number {
  return Math.min(Math.round(viewportHeight * DOCK_HEIGHT_MAX_RATIO), Math.max(DOCK_HEIGHT_MIN, Math.round(px)))
}

/** One browser-unique identity for a new dock occurrence. */
function uniqueKey(): string {
  const random = globalThis.crypto?.randomUUID?.()
  return random === undefined ? `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}` : `d${random}`
}

/** The dock tab store the plugin's two surfaces share. */
export class TerminalDock {
  /** Observable dock presentation and per-Session occurrences. */
  readonly state: SnapshotStore<TerminalDockState>
  private counter = 0

  constructor() {
    this.state = createSnapshotStore<TerminalDockState>(
      { open: false, height: DOCK_HEIGHT_DEFAULT, bySession: {} },
      { persist: { name: STORAGE_KEY } },
    )
    // Persisted layout is a durable boundary: an older or hand-edited record
    // may miss fields or carry tabs from the removed fork transport.
    const stored: unknown = this.state.getSnapshot()
    const record = typeof stored === 'object' && stored !== null ? stored as Record<string, unknown> : {}
    const bySession = normalizeSessions(record.bySession)
    this.state.set({
      open: record.open === true,
      height: typeof record.height === 'number' && Number.isFinite(record.height)
        ? clampDockHeight(record.height, typeof window === 'undefined' ? 800 : window.innerHeight)
        : DOCK_HEIGHT_DEFAULT,
      bySession,
    })
  }

  /**
   * Add one terminal to a Session's dock and show it.
   * @param sessionId - owning conversation.
   * @returns the new occurrence.
   */
  open(sessionId: SessionId): DockTab {
    this.counter += 1
    const key = uniqueKey()
    const tab: DockTab = {
      key,
      contentId: `${sessionId}:dock:${key}`,
      title: `Terminal ${this.session(sessionId).tabs.length + this.counter}`,
    }
    this.setSession(sessionId, {
      tabs: [...this.session(sessionId).tabs, tab],
      active: tab.key,
    })
    this.state.set({ ...this.state.getSnapshot(), open: true })
    return tab
  }

  /**
   * Remove one occurrence from its Session.
   * @param sessionId - owning conversation.
   * @param key - occurrence key.
   * @returns the removed occurrence, if it existed.
   */
  close(sessionId: SessionId, key: string): DockTab | undefined {
    const session = this.session(sessionId)
    const tab = session.tabs.find(candidate => candidate.key === key)
    if (tab === undefined) return undefined
    const tabs = session.tabs.filter(candidate => candidate.key !== key)
    this.setSession(sessionId, {
      tabs,
      active: session.active === key ? tabs.at(-1)?.key : session.active,
    })
    return tab
  }

  /**
   * Show one occurrence.
   * @param sessionId - owning conversation.
   * @param key - occurrence key.
   */
  activate(sessionId: SessionId, key: string): void {
    const session = this.session(sessionId)
    if (!session.tabs.some(tab => tab.key === key)) return
    this.setSession(sessionId, { ...session, active: key })
  }

  /** Flip the dock open or closed. */
  toggle(): void {
    const state = this.state.getSnapshot()
    this.state.set({ ...state, open: !state.open })
  }

  /**
   * Record the dock height after a drag.
   * @param px - dragged height.
   */
  setHeight(px: number): void {
    const state = this.state.getSnapshot()
    this.state.set({ ...state, height: clampDockHeight(px, typeof window === 'undefined' ? 800 : window.innerHeight) })
  }

  /**
   * One Session's occurrences and selection.
   * @param sessionId - owning conversation.
   * @returns the stored state, or an empty one.
   */
  session(sessionId: SessionId): DockSessionState {
    return this.state.getSnapshot().bySession[sessionId] ?? { tabs: [], active: undefined }
  }

  /** Every Session's occurrences in the flat form window holds consume. */
  allTabs(): { sessionId: SessionId; tabId: string; contentId: string }[] {
    return Object.entries(this.state.getSnapshot().bySession).flatMap(([sessionId, session]) =>
      session.tabs.map(tab => ({ sessionId: sessionId as SessionId, tabId: tab.key, contentId: tab.contentId })))
  }

  private setSession(sessionId: SessionId, session: DockSessionState): void {
    const state = this.state.getSnapshot()
    this.state.set({ ...state, bySession: { ...state.bySession, [sessionId]: session } })
  }
}

/** Structural read of a persisted session map; anything unrecognised is dropped. */
function normalizeSessions(value: unknown): Record<string, DockSessionState> {
  if (typeof value !== 'object' || value === null) return {}
  const result: Record<string, DockSessionState> = {}
  for (const [sessionId, session] of Object.entries(value as Record<string, unknown>)) {
    if (typeof session !== 'object' || session === null) continue
    const record = session as { tabs?: unknown; active?: unknown }
    if (!Array.isArray(record.tabs)) continue
    const tabs: DockTab[] = []
    for (const item of record.tabs) {
      if (typeof item !== 'object' || item === null) continue
      const tab = item as { key?: unknown; contentId?: unknown; title?: unknown }
      if (typeof tab.key !== 'string' || typeof tab.contentId !== 'string' || typeof tab.title !== 'string') continue
      tabs.push({ key: tab.key, contentId: tab.contentId, title: tab.title })
    }
    const active = typeof record.active === 'string' && tabs.some(tab => tab.key === record.active)
      ? record.active
      : tabs.at(-1)?.key
    result[sessionId] = { tabs, active }
  }
  return result
}
