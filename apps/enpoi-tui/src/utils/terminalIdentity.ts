/**
 * Client-terminal name detected through the XTVERSION probe (CSI > 0 q →
 * DCS > | name ST). Kept in its own module because both the Ink terminal
 * layer (which records the reply) and capability code (clipboard / native
 * selection) need it, and the terminal layer already imports the OSC module —
 * importing it back would create a cycle.
 *
 * The probe travels through the pty, so it identifies the terminal actually
 * attached to the user even over SSH, where `TERM_PROGRAM` is not forwarded.
 * Undefined means "not yet known" (probe still in flight, or the terminal does
 * not answer); callers must fall back to environment markers.
 * @module dsh-tui/terminalIdentity
 */

let probedName: string | undefined

/**
 * Record the XTVERSION reply. First answer wins (a re-probe must not rewrite
 * an already-resolved identity).
 * @param name - terminal name from the reply (e.g. `iTerm2 3.5.0`).
 */
export function setProbedTerminalName(name: string): void {
  if (probedName === undefined && name.trim() !== '') probedName = name
}

/**
 * The terminal name reported by XTVERSION, or undefined while unknown.
 * @returns the probed client-terminal name.
 */
export function probedTerminalName(): string | undefined {
  return probedName
}
