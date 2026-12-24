/**
 * Startup-phase refusal policy for the TUI's composer and slash commands.
 *
 * A channel that is still opening may honestly say it is starting. Once its
 * startup open failed, or the backend reports no reachable Host, the same
 * refusal must name the failure instead — and the hint row carries the one
 * command that fixes it. Session-browser commands such as `/resume` are
 * refused with that same answer while the failure stands, instead of opening
 * an empty list.
 * @module dsh-tui/startupNotice
 */

/** Commands that open the session browser/list and need a live session Host. */
const SESSION_BROWSER_COMMANDS: ReadonlySet<string> = new Set(['resume', 'sessions', 's', 'home', 'agentview'])

/** One refusal notice to render through `t()`. */
export interface StartupRefusalNotice {
  readonly key: 'startup-not-ready' | 'startup-failed-notice'
  readonly params: { readonly backend: string; readonly err?: string }
}

/**
 * Choose the honest notice for a refused input or command.
 * @param backend - display label of the active backend.
 * @param startupFailure - the channel's recorded startup failure, if any.
 * @returns the failure notice when startup failed, otherwise the starting notice.
 */
export function startupRefusalNotice(backend: string, startupFailure: string | undefined): StartupRefusalNotice {
  if (startupFailure !== undefined) {
    return { key: 'startup-failed-notice', params: { backend, err: startupFailure } }
  }
  return { key: 'startup-not-ready', params: { backend } }
}

/**
 * Whether an input/command must be refused before dispatch, and whether the
 * audit is about a failed startup rather than an in-progress one.
 * @param name - command name (undefined for plain text).
 * @param ready - `ChannelUi.ready` value.
 * @param startupFailure - recorded startup failure, if any.
 * @param bootSafe - predicate for commands allowed while startup is pending.
 * @returns true when the caller must refuse and notify.
 */
export function refusesAtStartup(
  name: string | undefined,
  ready: boolean,
  startupFailure: string | undefined,
  bootSafe: (name: string) => boolean,
): boolean {
  if (ready) return false
  if (name !== undefined && bootSafe(name)) {
    if (startupFailure === undefined) return false
    return SESSION_BROWSER_COMMANDS.has(name)
  }
  return true
}
