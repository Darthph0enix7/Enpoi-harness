/**
 * Error line construction and resolution (D3 §2.3).
 *
 * An error stays in the digested turn until a later identical command succeeds,
 * or a later edit touches the cited file and the same check passes. Resolution
 * is a pure fold over later turn activity.
 *
 * @module @deepseek-ai/dsh-context-engine/errors
 */

/** One durable error record. */
export interface ErrorRecord {
  /** Stable id inside the session (derived from the event seq by callers). */
  id: string
  /** Turn in which the failure happened. */
  turn: number
  /** Tool name that produced the failure. */
  tool: string
  /** Command that failed, for shell tools. */
  command?: string
  /** Process exit code, when recorded. */
  exitCode?: number | null
  /** Raw output used to extract codes and cited files. */
  output: string
  /** Files cited by compiler/test output or the failing tool arguments. */
  files: string[]
}

/** Later activity that can resolve an earlier error. */
export interface LaterActivity {
  turn: number
  /** Commands run after the error, with their outcome. */
  commands?: readonly {
    command: string
    success: boolean
    output?: string
  }[]
  /** Files edited after the error. */
  editedFiles?: readonly string[]
}

/** Resolution result. */
export interface ErrorResolution {
  resolved: boolean
  byTurn?: number
  note?: string
}

/** Normalize one command for identity comparison. */
export function normalizeCommand(command: string): string {
  return command
    .replaceAll(/\\\r?\n/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()
}

/** Extract file paths cited by common compiler diagnostics. */
export function citedFiles(output: string): string[] {
  const found = new Set<string>()
  const pattern = /(?:^|\s)([\w./@-]+\.(?:[cm]?[jt]sx?|go|py|rs|java|rb|php|cs|c|cc|cpp|h|hpp|swift|kt))(?::\d+)?/gmu
  for (const match of output.matchAll(pattern)) {
    if (match[1] !== undefined) found.add(match[1])
  }
  return [...found]
}

/** Extract the first bounded diagnostic message from output. */
export function diagnosticMessage(output: string, maxChars = 120): string {
  const line = output
    .split('\n')
    .map(value => value.trim())
    .find(value => /(?:error|failed|FAIL|Error|✗)/u.test(value) && value.length > 0)
    ?? output.split('\n').find(value => value.trim().length > 0)
    ?? ''
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line
}

function sameCheck(error: ErrorRecord, command: string): boolean {
  if (error.command === undefined) return false
  return normalizeCommand(error.command) === normalizeCommand(command)
}

function checkFamily(command: string): string | undefined {
  return /\b(vitest|jest|pytest|cargo test|go test|tsc|typecheck|test)\b/u.exec(command)?.[1]
}

function sameCheckFamily(error: ErrorRecord, command: string): boolean {
  if (error.command === undefined) return false
  const expected = checkFamily(error.command)
  return expected !== undefined && expected === checkFamily(command)
}

function touchesCitedFile(error: ErrorRecord, edited: readonly string[]): boolean {
  const cited = new Set(error.files.map(path => path.replaceAll('\\', '/')))
  return edited.some((path) => {
    const normalized = path.replaceAll('\\', '/')
    if (cited.has(normalized)) return true
    const base = normalized.split('/').pop()
    return base !== undefined && [...cited].some(candidate => candidate.endsWith(`/${base}`) || candidate === base)
  })
}

/**
 * Resolve one error against later activity.
 *
 * Resolution succeeds when a later command with the identical normalized form
 * succeeds, or when a later turn edits a cited file and repeats the same check
 * with a successful exit. A later failure of the same check does not resolve.
 */
export function resolveError(error: ErrorRecord, later: readonly LaterActivity[]): ErrorResolution {
  for (const activity of later) {
    if (activity.turn <= error.turn) continue
    for (const command of activity.commands ?? []) {
      if (!sameCheck(error, command.command) || !command.success) continue
      return { resolved: true, byTurn: activity.turn, note: `command passed (turn ${String(activity.turn)})` }
    }
    if (error.command === undefined) continue
    if (!touchesCitedFile(error, activity.editedFiles ?? [])) continue
    for (const command of activity.commands ?? []) {
      if (!sameCheckFamily(error, command.command) || !command.success) continue
      return { resolved: true, byTurn: activity.turn, note: `edit + same check passed (turn ${String(activity.turn)})` }
    }
  }
  return { resolved: false }
}

/** Build one deterministic error line, optionally with a resolution note. */
export function buildErrorLine(error: ErrorRecord, resolution?: ErrorResolution): string {
  const location = `[turn ${String(error.turn)} · ${error.tool}]`
  const command = error.command === undefined ? '' : ` ${error.command}`
  const exit = error.exitCode === undefined || error.exitCode === null ? '' : ` → exit ${String(error.exitCode)}`
  const code = extractCode(error.output)
  const file = error.files[0]
  const diagnostic = diagnosticMessage(error.output)
  const detail = [
    code,
    file,
    diagnostic,
  ].filter(part => part !== undefined && part.length > 0).join(' ')
  const resolved = resolution?.resolved === true
    ? ` (resolved: ${resolution.note ?? `turn ${String(resolution.byTurn ?? error.turn)}`})`
    : ''
  return `✗ ${location}${command}${exit}${detail.length > 0 ? ` · ${detail}` : ''}${resolved}`
}

function extractCode(output: string): string | undefined {
  return /(?:error\s+)?(TS\d{3,5}|[A-Z][A-Z0-9_]{2,}_ERROR|[A-Z_]+_FAILED)/u.exec(output)?.[1]
}

/** Resolve and render a set of errors against later turn activity. */
export function resolveErrorLines(
  errors: readonly ErrorRecord[],
  later: readonly LaterActivity[],
): { lines: string[]; unresolved: ErrorRecord[]; resolved: ErrorRecord[] } {
  const lines: string[] = []
  const unresolved: ErrorRecord[] = []
  const resolved: ErrorRecord[] = []
  for (const error of errors) {
    const resolution = resolveError(error, later)
    const line = buildErrorLine(error, resolution)
    lines.push(line)
    if (resolution.resolved) resolved.push(error)
    else unresolved.push(error)
  }
  return { lines, unresolved, resolved }
}
