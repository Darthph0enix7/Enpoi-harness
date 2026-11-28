/** Types shared by the bottom dock's registration and its lazy component. */
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TerminalView, TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TerminalDockState } from './dock.ts'

/** Injected dock presentation and terminal-model commands. */
export interface TerminalDockInjected {
  readonly hooks: {
    readonly dock: HostObservable<TerminalDockState>
    readonly theme: HostObservable<ThemeSnapshot>
  }
  readonly keyedHooks: { readonly dockTerminal: (key: string) => HostObservable<TerminalViewState> | undefined }
  /** @param key - `${sessionId}\u0000${occurrence}` composite. @returns its model. */
  readonly view: (key: string) => TerminalView
  readonly openTab: (sessionId: SessionId) => void
  readonly closeTab: (sessionId: SessionId, key: string) => void
  readonly activateTab: (sessionId: SessionId, key: string) => void
  readonly toggleDock: () => void
  readonly setDockHeight: (px: number) => void
}

/** Composed props of the dock occupant. */
export type TerminalDockProps =
  & PropsRuntime<'shell.overlay'>
  & PropsLocale<'sidebarTerminal'>
  & InjectFace<TerminalDockInjected>

