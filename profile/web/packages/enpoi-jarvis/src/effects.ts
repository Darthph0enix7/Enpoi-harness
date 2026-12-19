/**
 * Job effects classification.
 *
 * A job reports `effects: none` only when the classifier saw no write-class
 * tool call: no file mutation tool, no jarvis-admin mutation, no script tool
 * without a `readOnly` declaration, no MCP tool without `readOnlyHint: true`,
 * and no shell command outside a conservative read-only command grammar.
 * Anything unknown is write-class, so an unreported write can never become
 * `effects: none`.
 */
import { DEFAULT_READ_ONLY_TOOLS, matchesToolPattern } from './core.ts'

/** Shipped read-only shell command allowlist (requirements doc 115 §2). */
export const DEFAULT_READ_ONLY_COMMANDS: readonly string[] = [
  'ls', 'du', 'df', 'cat', 'head', 'tail', 'find', 'grep', 'rg', 'stat', 'wc',
  'file', 'which', 'echo', 'pwd', 'date', 'git', 'ps', 'free', 'uptime', 'sed',
]

/** Shell tool names whose command argument goes through the command parser. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh', 'shell', 'run_shell'])

/** Tool names that always mutate (fs mutations, jarvis-admin, memory store). */
export const WRITE_CLASS_TOOLS: readonly string[] = [
  'edit', 'write', 'apply_patch', 'patch', 'str_replace_editor', 'str_replace',
  'mkdir', 'rm', 'rmdir', 'mv', 'cp', 'copy', 'delete', 'move', 'rename', 'touch',
  'create', 'create_file', 'write_file', 'edit_file', 'multi_edit', 'notebook_edit',
  'jarvis_memory_save', 'jarvis_memory_confirm', 'jarvis_memory_rescind',
  'jarvis_settings_set', 'jarvis_mcp_save', 'jarvis_mcp_enable', 'jarvis_mcp_remove',
  'jarvis_skill_write', 'jarvis_skill_delete', 'jarvis_tool_create', 'jarvis_tool_remove',
  'jarvis_role_save', 'jarvis_role_remove', 'jarvis_seat_groups_set',
]

const WRITE_CLASS_SET: ReadonlySet<string> = new Set(WRITE_CLASS_TOOLS)

/** The outcome of classifying one tool call. */
export interface ToolCallClassification {
  /** True when the call may have changed external state (conservative). */
  readonly writeClass: boolean
  /** Short explanation for diagnostics/tests. */
  readonly reason: string
}

/** The outcome of parsing one shell command string. */
export interface ShellCommandClassification {
  readonly readOnly: boolean
  readonly reason: string
}

/** One tokenized shell segment. */
interface ShellToken {
  readonly value: string
  readonly quoted: boolean
}

/** Split one shell command into operator-separated segments, rejecting any write syntax. */
function splitShellSegments(command: string): { segments: string[][]; problem?: string } {
  const segments: string[][] = []
  let segment: string[] = []
  let token = ''
  let tokenQuoted = false
  let inToken = false
  const pushToken = (): void => {
    if (!inToken) return
    segment.push(token)
    token = ''
    tokenQuoted = false
    inToken = false
  }
  const pushSegment = (): void => {
    pushToken()
    if (segment.length > 0) segments.push(segment)
    segment = []
  }
  const problem = (reason: string): { segments: string[][]; problem: string } => ({ segments, problem: reason })
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? ''
    if (char === "'") {
      const end = command.indexOf("'", index + 1)
      if (end < 0) return problem('unterminated single quote')
      const value = command.slice(index + 1, end)
      if (value.includes('`') || value.includes('$(')) return problem('command substitution')
      token += value
      tokenQuoted = true
      inToken = true
      index = end
      continue
    }
    if (char === '"') {
      let value = ''
      let closed = false
      let cursor = index + 1
      for (; cursor < command.length; cursor += 1) {
        const inner = command[cursor] ?? ''
        if (inner === '"') { closed = true; break }
        if (inner === '\\' && cursor + 1 < command.length) {
          cursor += 1
          value += command[cursor] ?? ''
          continue
        }
        value += inner
      }
      if (!closed) return problem('unterminated double quote')
      if (value.includes('`') || value.includes('$(')) return problem('command substitution')
      token += value
      tokenQuoted = true
      inToken = true
      index = cursor
      continue
    }
    if (char === '`') return problem('command substitution')
    if (char === '$' && command[index + 1] === '(') return problem('command substitution')
    if (char === '\\' && index + 1 < command.length) {
      index += 1
      token += command[index] ?? ''
      inToken = true
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      pushToken()
      continue
    }
    if (char === '\n') {
      pushSegment()
      continue
    }
    if (char === ';') {
      pushSegment()
      continue
    }
    if (char === '|') {
      if (command[index + 1] === '|' || command[index + 1] === '&') {
        if (command[index + 1] === '&') return problem('pipe to stderr is mutating')
        index += 1
      }
      pushSegment()
      continue
    }
    if (char === '&') {
      if (command[index + 1] === '&') {
        index += 1
        pushSegment()
        continue
      }
      return problem('background command')
    }
    if (char === '>' || char === '<') return problem('shell redirect')
    if (char === '(' || char === ')' || char === '{' || char === '}') return problem('shell grouping')
    token += char
    inToken = true
  }
  pushSegment()
  void tokenQuoted
  return { segments }
}

/** Commands with write-capable flags checked even when the command is allowlisted. */
function segmentProblem(tokens: readonly string[], command: string, args: readonly string[]): string | undefined {
  if (command === 'tee') return 'tee writes files'
  if (command === 'find') {
    if (args.some(arg => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(arg))) {
      return 'find with a write or exec action'
    }
  }
  if (command === 'sed') {
    if (args.some(arg => arg === '-i' || arg.startsWith('-i') && !arg.startsWith('--') || arg === '--in-place' || arg.startsWith('--in-place='))) {
      return 'sed in-place edit'
    }
    const scripts = args.filter(arg => !arg.startsWith('-'))
    for (const script of scripts) {
      if (/(?:^|[;{\s])(?:w|W|e)(?:\s|$)/u.test(script) || /\/[wWe]\b/u.test(script)) return 'sed script writes or executes'
    }
  }
  if (command === 'git') {
    let cursor = 0
    while (cursor < args.length) {
      const arg = args[cursor] ?? ''
      if (arg === '-C' || arg === '--git-dir' || arg === '--work-tree') { cursor += 2; continue }
      if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=') || arg === '--no-pager') { cursor += 1; continue }
      if (arg.startsWith('-')) return `git global option ${arg}`
      break
    }
    const sub = args[cursor]
    if (sub === undefined) return 'git without a subcommand'
    if (!['status', 'log', 'diff', 'show'].includes(sub)) return `git ${sub} is not read-only`
    if (args.slice(cursor + 1).some(arg => arg === '--output' || arg.startsWith('--output='))) return 'git --output writes a file'
  }
  if (command === 'date') {
    if (args.some(arg => arg === '-s' || arg === '--set' || arg.startsWith('--set='))) return 'date --set changes the clock'
  }
  void tokens
  return undefined
}

/**
 * Parse one shell command conservatively. Pipelines and `&&`/`||`/`;` chains
 * are read-only only when every segment is read-only; redirects, `tee`,
 * `sed -i`, `find -delete/-exec`, unknown commands and any questionable syntax
 * are mutating.
 * @param command - raw shell command line.
 * @param allowedCommands - command basename allowlist (settings `effects.readOnlyCommands`).
 * @returns the classification and a short reason.
 */
export function classifyShellCommand(
  command: string,
  allowedCommands: readonly string[] = DEFAULT_READ_ONLY_COMMANDS,
): ShellCommandClassification {
  const trimmed = command.trim()
  if (trimmed === '') return { readOnly: false, reason: 'empty shell command' }
  const split = splitShellSegments(trimmed)
  if (split.problem !== undefined) return { readOnly: false, reason: split.problem }
  if (split.segments.length === 0) return { readOnly: false, reason: 'no command' }
  const allowed = new Set(allowedCommands.map(name => name.trim()).filter(name => name !== ''))
  for (const segment of split.segments) {
    let cursor = 0
    while (cursor < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(segment[cursor] ?? '')) cursor += 1
    const first = segment[cursor]
    if (first === undefined) return { readOnly: false, reason: 'assignment-only command' }
    const rawCommand = first.includes('/') ? first.slice(first.lastIndexOf('/') + 1) : first
    const args = segment.slice(cursor + 1)
    if (!allowed.has(rawCommand)) return { readOnly: false, reason: `unknown command ${rawCommand}` }
    const problem = segmentProblem(segment, rawCommand, args)
    if (problem !== undefined) return { readOnly: false, reason: problem }
  }
  return { readOnly: true, reason: 'read-only command chain' }
}

/** Pull the command string out of a shell tool's parsed arguments. */
export function shellCommandOf(args: unknown): string | undefined {
  let parsed: unknown = args
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed) as unknown } catch { return undefined }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  for (const key of ['command', 'cmd', 'script']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/** One tool-call observation for effects classification. */
export interface EffectToolCall {
  readonly name: string
  readonly arguments?: unknown
  /** MCP annotation / script declaration forwarded from the tool definition. */
  readonly readOnlyHint?: boolean
}

/** Settings that shape effects classification. */
export interface EffectClassifierSettings {
  readonly readOnlyTools?: readonly string[]
  readonly readOnlyCommands?: readonly string[]
}

/**
 * Classify one tool call as read-only or write-class. The explicit
 * `effects.readOnlyTools` allowlist and a tool-declared `readOnlyHint` win;
 * shell commands go through the conservative parser; everything else that is
 * not known read-only is write-class.
 * @param call - tool name, parsed arguments and declared read-only hint.
 * @param settings - current classifier settings.
 * @returns write-class verdict with a short reason.
 */
export function classifyToolCall(call: EffectToolCall, settings: EffectClassifierSettings = {}): ToolCallClassification {
  const name = call.name.trim()
  if (name === '') return { writeClass: true, reason: 'unnamed tool' }
  const patterns = settings.readOnlyTools ?? DEFAULT_READ_ONLY_TOOLS
  if (patterns.some(pattern => matchesToolPattern(name, pattern))) return { writeClass: false, reason: 'read-only tool allowlist' }
  if (call.readOnlyHint === true) return { writeClass: false, reason: 'tool declared readOnlyHint' }
  if (SHELL_TOOLS.has(name)) {
    const command = shellCommandOf(call.arguments)
    if (command === undefined) return { writeClass: true, reason: 'shell call without a readable command' }
    const parsed = classifyShellCommand(command, settings.readOnlyCommands ?? DEFAULT_READ_ONLY_COMMANDS)
    return { writeClass: !parsed.readOnly, reason: `shell: ${parsed.reason}` }
  }
  if (WRITE_CLASS_SET.has(name)) return { writeClass: true, reason: 'write-class tool' }
  if (name.startsWith('mcp__')) return { writeClass: true, reason: 'MCP tool without readOnlyHint' }
  return { writeClass: true, reason: 'unknown tool' }
}

/** Parse an explicit model declaration like `effects: none` in the final answer. */
export function parseDeclaredEffect(text: string): 'none' | 'applied' | 'unknown' | undefined {
  const match = /\beffects\b["'`]?\s*(?:[:=]|is)\s*["'`]?(none|applied|unknown)\b/iu.exec(text)
  if (match === null) return undefined
  const value = (match[1] ?? '').toLowerCase()
  return value === 'none' || value === 'applied' || value === 'unknown' ? value : undefined
}
