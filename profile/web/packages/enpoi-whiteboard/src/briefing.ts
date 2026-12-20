/**
 * Project briefing for a freshly spawned subagent.
 *
 * The board is the durable project briefing (what the project is, its vision,
 * where the code/docs live, conventions and current focus). A child must not
 * have to rediscover it, so every local child gets one compact block at spawn:
 * the project board plus the current Keeper state and two pointer lines. The
 * block is budgeted against the child's model window and truncation keeps every
 * Markdown heading, so the structure survives even when the body is shortened.
 *
 * @module dsh-enpoi-whiteboard/briefing
 */

/** Heading of the assembled child briefing block. */
export const BRIEFING_HEADER = '## Project briefing'

/** Default ceiling for the briefing block, independent of the model window. */
export const DEFAULT_BRIEFING_MAX_TOKENS = 12_000

/** Fraction of the child model window the briefing may use. */
export const DEFAULT_BRIEFING_WINDOW_RATIO = 0.08

/** Floor so a tiny model still receives a usable briefing. */
export const DEFAULT_BRIEFING_MIN_TOKENS = 600

/** Conservative characters-per-token estimate, matching the board budget. */
const CHARS_PER_TOKEN = 4

/** Effective briefing knobs from `context.subagents.*`. */
export interface BriefingSettings {
  /** Whether local children receive the briefing at all (default true). */
  enabled: boolean
  /** Explicit token ceiling; omitted scales from the model window. */
  tokens?: number
  /** Roles that receive it; omitted means every role. */
  roles?: readonly string[]
  /** Whether a role without an explicit entry receives it (default true). */
  defaultForRoles: boolean
}

/** One assembly input. */
export interface BriefingParts {
  /** The project board text, if any. */
  board?: string
  /** The current Keeper block or legacy Living Brief/checkpoint text. */
  keeper?: string
}

/** Truncation that keeps every Markdown heading. */
export interface BriefingTruncation {
  text: string
  truncated: boolean
}

/** Estimate tokens the same way the board does (4 chars/token, rounded up). */
export function estimateBriefingTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN)
}

/**
 * Resolve the briefing token ceiling. An explicit setting always wins; else
 * `min(12k, 8% window)`, floored so small models still get the briefing.
 * @param window - child model input window in tokens, when known.
 * @param override - explicit `context.subagents.briefingTokens`.
 * @returns a positive integer token ceiling.
 */
export function resolveBriefingTokens(window?: number, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  if (typeof window === 'number' && Number.isFinite(window) && window > 0) {
    return Math.max(DEFAULT_BRIEFING_MIN_TOKENS, Math.min(DEFAULT_BRIEFING_MAX_TOKENS, Math.floor(window * DEFAULT_BRIEFING_WINDOW_RATIO)))
  }
  return DEFAULT_BRIEFING_MAX_TOKENS
}

/** Whether this role receives the briefing under the configured role policy. */
export function briefingRoleEnabled(settings: BriefingSettings, role?: string): boolean {
  if (!settings.enabled) return false
  if (settings.roles === undefined) return true
  if (role === undefined) return settings.defaultForRoles
  return settings.roles.includes(role)
}

/**
 * Truncate Markdown to a token ceiling while retaining every heading line.
 * Body lines are dropped from the end first; headings that would otherwise be
 * lost are appended, and a marker points at the full text.
 * @param text - Markdown text.
 * @param maxTokens - positive token ceiling.
 * @returns the bounded text and whether anything was dropped.
 */
export function truncateBriefing(text: string, maxTokens: number): BriefingTruncation {
  if (estimateBriefingTokens(text) <= maxTokens) return { text, truncated: false }
  const lines = text.split('\n')
  const isHeading = (line: string): boolean => /^#{1,6}\s/.test(line)
  const kept: string[] = []
  let used = 0
  const reserve = estimateBriefingTokens('\n_(briefing truncated — full board: board_read, more history: ctx_search)_')
  for (const line of lines) {
    const cost = estimateBriefingTokens(line) + 1
    if (isHeading(line) || used + cost + reserve <= maxTokens) {
      kept.push(line)
      used += cost
    }
  }
  // Preserve headings that were only reachable after a long body.
  for (const heading of lines.filter(isHeading)) {
    if (!kept.includes(heading)) {
      kept.push(heading)
      used += estimateBriefingTokens(heading) + 1
    }
  }
  const marker = '\n_(briefing truncated — full board: board_read, more history: ctx_search)_'
  const out = `${kept.join('\n').trimEnd()}${marker}`
  return { text: out, truncated: true }
}

/**
 * Assemble the compact child-facing briefing. Empty parts are omitted; the
 * pointer lines are always present because they tell the child how to go
 * deeper without the orchestrator repeating itself.
 * @param parts - board and Keeper text.
 * @param maxTokens - token ceiling for the whole block.
 * @returns the briefing text (empty when there is nothing to say).
 */
export function assembleProjectBriefing(parts: BriefingParts, maxTokens: number): string {
  const board = parts.board?.trim() ?? ''
  const keeper = parts.keeper?.trim() ?? ''
  if (board.length === 0 && keeper.length === 0) return ''
  const sections: string[] = [BRIEFING_HEADER]
  if (board.length > 0) {
    sections.push('', board)
  }
  if (keeper.length > 0) {
    sections.push('', '## Current state', '', keeper)
  }
  sections.push('', 'Search more with ctx_search; read the full board with board_read.')
  const assembled = sections.join('\n')
  return truncateBriefing(assembled, maxTokens).text
}
