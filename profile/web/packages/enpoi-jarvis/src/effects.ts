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

/**
 * Shipped hub MCP tools known read-only (raw hub tool names; the
 * `mcp__jarvis-hub__<name>` / `mcp__jarvis__<name>` spellings match too).
 * Configurable through `effects.hubReadOnlyTools`.
 */
export const DEFAULT_HUB_READ_ONLY_TOOLS: readonly string[] = [
  'notes_for', 'notes_search', 'devices_status', 'knowledge_search', 'knowledge_facts',
  'calendar_agenda', 'calendar_events_list', 'tasks_list', 'task_list',
  'unical_events', 'unical_changes', 'unical_course_rules_list', 'operator_rules_list',
  'automation_list', 'automation_status', 'automation_get', 'automation_history',
  'automation_candidates_list', 'automation_playbook_get', 'approval_status',
  'report_progress', 'collection_list', 'collection_get', 'collection_search',
  'index_list', 'playbook_get', 'learning_suggestions_list', 'fast_tool_list',
  'memory_search', 'memory_list', 'memory_get', 'revoked',
]

/** Whether a tool name is one of the read-only hub MCP tools in the allow-list. */
export function matchesHubReadOnlyTool(name: string, allowList: readonly string[] = DEFAULT_HUB_READ_ONLY_TOOLS): boolean {
  for (const entry of allowList) {
    const pattern = entry.trim()
    if (pattern === '') continue
    if (matchesToolPattern(name, pattern)) return true
    for (const prefix of ['mcp__jarvis-hub__', 'mcp__jarvis__']) {
      if (matchesToolPattern(name, `${prefix}${pattern}`)) return true
    }
  }
  return false
}

/** Shipped read-only shell command allowlist (requirements doc 115 §2). */
export const DEFAULT_READ_ONLY_COMMANDS: readonly string[] = [
  'ls', 'du', 'df', 'cat', 'head', 'tail', 'find', 'grep', 'rg', 'stat', 'wc',
  'file', 'which', 'echo', 'pwd', 'date', 'git', 'ps', 'free', 'uptime', 'sed',
  // Common read filters (doc 120 A1).
  'sort', 'uniq', 'cut', 'tr', 'awk', 'jq', 'xargs', 'tree',
  'env', 'printenv', 'realpath', 'basename', 'dirname',
  // Shell state and inspection commands without a writing form.
  'cd', 'test', 'true', 'false', 'id', 'whoami', 'uname', 'nproc', 'sha256sum', 'md5sum', 'cmp',
  // Accepted only in their reading forms; see segmentProblem.
  'command', 'ss', 'systemctl', 'journalctl',
]

/** Shipped PowerShell read-only cmdlets/aliases (used alongside POSIX rules on win32). */
export const DEFAULT_PWSH_READ_ONLY_COMMANDS: readonly string[] = [
  ...DEFAULT_READ_ONLY_COMMANDS,
  'Get-ChildItem', 'Get-Content', 'Get-Item', 'Get-ItemProperty', 'Get-Location',
  'Get-Process', 'Get-Date', 'Get-Command', 'Get-Help', 'Get-Member', 'Get-FileHash',
  'Get-Acl', 'Get-PSDrive', 'Get-Volume', 'Get-ComputerInfo', 'Get-CimInstance', 'Get-WmiObject',
  'Select-String', 'Select-Object', 'Where-Object', 'Sort-Object', 'Measure-Object',
  'Format-Table', 'Format-List', 'Format-Wide', 'Out-String', 'Out-Host', 'Out-Default',
  'Test-Path', 'Resolve-Path', 'Split-Path', 'Join-Path', 'ConvertFrom-Json', 'ConvertTo-Json',
  'Write-Output', 'Write-Host', 'Write-Verbose', 'Get-Unique', 'Group-Object', 'Compare-Object',
  // Common Windows command/alias spellings (read-only).
  'dir', 'type', 'findstr', 'where', 'gci', 'gc', 'gi', 'gps', 'ls', 'cat', 'select', 'sort',
  'measure', 'ft', 'fl', 'sls',
]

/** Shell grammar dialect used to classify a command string. */
export type ShellCommandDialect = 'posix' | 'pwsh'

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

/**
 * Parse one shell redirection at `index` (pointing at `<`, `>` or `&>`).
 * Only non-writing forms from doc 120 A1 are accepted: output to `/dev/null`
 * (`>`, `>>`, `N>`, `&>`, `&>>`, `>&`) and fd duplication (`2>&1`, `>&2`).
 * @returns the index after the redirection, or a refusal reason.
 */
function parseRedirect(command: string, index: number): { next: number; problem?: string } {
  let cursor = index
  const char = command[cursor] ?? ''
  if (char === '<') return { next: cursor + 1, problem: 'shell redirect' }
  if (char === '&') {
    // `&>` / `&>>` send both stdout and stderr to a file.
    if (command[cursor + 1] !== '>') return { next: cursor + 1, problem: 'background command' }
    cursor += 2
    if (command[cursor] === '>') cursor += 1
    return parseRedirectTarget(command, cursor)
  }
  // char === '>'
  cursor += 1
  if (command[cursor] === '>') cursor += 1
  if (command[cursor] === '&') {
    cursor += 1
    const start = cursor
    while (/[0-9]/u.test(command[cursor] ?? '')) cursor += 1
    if (cursor === start) return { next: cursor, problem: 'shell redirect' }
    const after = command[cursor]
    if (after !== undefined && !/[\s;|&)]/u.test(after)) return { next: cursor, problem: 'shell redirect' }
    return { next: cursor }
  }
  return parseRedirectTarget(command, cursor)
}

function parseRedirectTarget(command: string, cursor: number): { next: number; problem?: string } {
  while (command[cursor] === ' ' || command[cursor] === '\t') cursor += 1
  const rest = command.slice(cursor)
  // POSIX `/dev/null` and PowerShell `$null` (e.g. `2>$null`) are both
  // non-writing sinks; every other target remains a write-class redirect.
  for (const target of ['/dev/null', '$null']) {
    if (rest.slice(0, target.length).toLowerCase() !== target) continue
    const after = command[cursor + target.length]
    if (after === undefined || /[\s;|&)\r\n]/u.test(after)) {
      return { next: cursor + target.length }
    }
  }
  return { next: cursor, problem: 'shell redirect' }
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
      if (command[index + 1] === '>') {
        const redirect = parseRedirect(command, index)
        if (redirect.problem !== undefined) return problem(redirect.problem)
        index = redirect.next - 1
        continue
      }
      return problem('background command')
    }
    if (char === '>' || char === '<') {
      // An attached fd prefix (`2>/dev/null`, `2>&1`) is not an argument.
      if (inToken && !tokenQuoted && /^[0-9]+$/u.test(token)) {
        token = ''
        inToken = false
      }
      const redirect = parseRedirect(command, index)
      if (redirect.problem !== undefined) return problem(redirect.problem)
      index = redirect.next - 1
      continue
    }
    if (char === '(' || char === ')' || char === '{' || char === '}') return problem('shell grouping')
    token += char
    inToken = true
  }
  pushSegment()
  void tokenQuoted
  return { segments }
}

function isAllowlisted(raw: string, allowed: ReadonlySet<string>, dialect: ShellCommandDialect): boolean {
  return allowed.has(dialect === 'pwsh' ? raw.toLowerCase() : raw)
}

/**
 * Whether an argument selects one of the long options, including the shortened
 * spellings the GNU option parser accepts (`--vac` for `--vacuum-size`).
 */
function longOptionMatches(arg: string, options: readonly string[]): boolean {
  if (!arg.startsWith('--') || arg.length < 3) return false
  const name = arg.split('=', 1)[0] ?? arg
  return options.some(option => name.startsWith(option) || option.startsWith(name))
}

/** Commands with write-capable flags checked even when the command is allowlisted. */
function segmentProblem(tokens: readonly string[], command: string, args: readonly string[], allowed: ReadonlySet<string>, dialect: ShellCommandDialect = 'posix', depth = 0): string | undefined {
  if (depth > 4) return 'nested command depth exceeded'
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
  if (command === 'command') {
    if (args[0] !== '-v' && args[0] !== '-V') return 'command runs another command'
  }
  if (command === 'ss') {
    if (args.some(arg => longOptionMatches(arg, ['--kill']) || /^-[A-Za-z]*K/u.test(arg))) return 'ss --kill closes sockets'
    if (args.some(arg => longOptionMatches(arg, ['--diag']) || /^-[A-Za-z]*D/u.test(arg))) return 'ss --diag writes a file'
  }
  if (command === 'systemctl') {
    // An option before the subcommand can take the next word as its value, which would hide the real subcommand.
    const sub = args.find(arg => !['--user', '--system', '--no-pager'].includes(arg))
    const reading = ['status', 'show', 'cat', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-timers']
    if (sub === undefined || !reading.includes(sub)) return `systemctl ${sub ?? 'without a subcommand'} is not read-only`
  }
  if (command === 'journalctl') {
    const writing = ['--vacuum', '--rotate', '--flush', '--sync', '--relinquish-var', '--smart-relinquish-var', '--setup-keys', '--update-catalog', '--cursor-file']
    if (args.some(arg => longOptionMatches(arg, writing))) return 'journalctl changes the journal or writes a file'
  }
  if (command === 'date') {
    if (args.some(arg => arg === '-s' || arg === '--set' || arg.startsWith('--set='))) return 'date --set changes the clock'
  }
  if (command === 'sort') {
    for (let cursor = 0; cursor < args.length; cursor += 1) {
      const arg = args[cursor] ?? ''
      if (arg === '-o' || arg === '--output' || arg.startsWith('--output=') || (arg.startsWith('-o') && arg.length > 2)) return 'sort output file'
      if (arg === '--compress-program' || arg.startsWith('--compress-program=')) return 'sort compress program executes'
      if (arg === '-T' || arg === '--temporary-directory' || arg.startsWith('--temporary-directory=')) return 'sort temporary directory'
    }
  }
  if (command === 'uniq') {
    let positional = 0
    let cursor = 0
    while (cursor < args.length) {
      const arg = args[cursor] ?? ''
      if (arg === '--') { positional += args.length - cursor - 1; break }
      if (arg === '-f' || arg === '-s' || arg === '-w' || arg === '--skip-fields' || arg === '--skip-chars' || arg === '--check-chars') { cursor += 2; continue }
      if (arg.startsWith('-') && arg !== '-') { cursor += 1; continue }
      positional += 1
      if (positional > 1) return 'uniq output file'
      cursor += 1
    }
  }
  if (command === 'tree') {
    if (args.some(arg => arg === '-o' || arg === '--output' || arg.startsWith('--output=') || (arg.startsWith('-o') && arg.length > 2))) return 'tree output file'
  }
  if (command === 'awk') {
    for (let cursor = 0; cursor < args.length; cursor += 1) {
      const arg = args[cursor] ?? ''
      if (arg === '-i' || arg.startsWith('-i') || arg === '--include' || arg.startsWith('--include=') || arg === '--in-place') return 'awk in-place option'
      if (arg === '-f' || arg === '--file' || arg === '-v' || arg === '--assign' || arg === '-F' || arg === '--field-separator') { cursor += 1; continue }
      if (arg.startsWith('-')) continue
      if (/\bsystem\s*\(/u.test(arg)) return 'awk system() executes commands'
      if (arg.includes('|')) return 'awk pipe executes commands'
      if (/\bprint[f]?\b[^;{}\n]*>>?/u.test(arg)) return 'awk redirect writes files'
    }
  }
  if (command === 'env') {
    let cursor = 0
    while (cursor < args.length) {
      const arg = args[cursor] ?? ''
      if (arg === '--') { cursor += 1; break }
      if (arg === '-i' || arg === '--ignore-environment' || arg === '-0' || arg === '--null' || arg === '-v' || arg === '--debug') { cursor += 1; continue }
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') { cursor += 2; continue }
      if (arg.startsWith('--unset=') || arg.startsWith('--chdir=')) { cursor += 1; continue }
      if (arg === '-S' || arg.startsWith('-S') || arg === '--split-string' || arg.startsWith('--split-string=')) return 'env split-string could smuggle a command'
      if (arg.startsWith('-')) return `env option ${arg}`
      if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg)) { cursor += 1; continue }
      break
    }
    const child = args[cursor]
    if (child === undefined) return undefined
    const childArgs = args.slice(cursor + 1)
    const raw = child.includes('/') ? child.slice(child.lastIndexOf('/') + 1) : child
    if (!isAllowlisted(raw, allowed, dialect)) return `unknown command ${raw}`
    return segmentProblem(tokens, dialect === 'pwsh' ? raw.toLowerCase() : raw, childArgs, allowed, dialect, depth + 1)
  }
  if (command === 'xargs') {
    let cursor = 0
    while (cursor < args.length) {
      const arg = args[cursor] ?? ''
      if (arg === '--') { cursor += 1; break }
      if (['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-x', '--exit'].includes(arg)) { cursor += 1; continue }
      if (['-n', '-L', '-P', '-I', '-d', '-s', '-E', '-e', '-a', '--max-args', '--max-lines', '--max-procs', '--replace', '--delimiter', '--max-chars', '--eof', '--arg-file'].includes(arg)) { cursor += 2; continue }
      if (arg.startsWith('--max-args=') || arg.startsWith('--max-lines=') || arg.startsWith('--max-procs=') || arg.startsWith('--replace=') || arg.startsWith('--delimiter=') || arg.startsWith('--max-chars=') || arg.startsWith('--eof=') || arg.startsWith('--arg-file=')) { cursor += 1; continue }
      if (/^-(?:n|L|P|I|d|s|E|e|a).+/u.test(arg)) { cursor += 1; continue }
      if (arg.startsWith('-')) return `xargs option ${arg}`
      break
    }
    const child = args[cursor] ?? 'echo'
    const childArgs = args.slice(cursor + 1)
    const raw = child.includes('/') ? child.slice(child.lastIndexOf('/') + 1) : child
    if (!isAllowlisted(raw, allowed, dialect)) return `unknown command ${raw}`
    return segmentProblem(tokens, dialect === 'pwsh' ? raw.toLowerCase() : raw, childArgs, allowed, dialect, depth + 1)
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
  dialect: ShellCommandDialect = 'posix',
): ShellCommandClassification {
  const trimmed = command.trim()
  if (trimmed === '') return { readOnly: false, reason: 'empty shell command' }
  const split = splitShellSegments(trimmed)
  if (split.problem !== undefined) return { readOnly: false, reason: split.problem }
  if (split.segments.length === 0) return { readOnly: false, reason: 'no command' }
  const source = dialect === 'pwsh'
    ? [...DEFAULT_PWSH_READ_ONLY_COMMANDS, ...allowedCommands]
    : allowedCommands
  const allowed = new Set(source
    .map(name => dialect === 'pwsh' ? name.trim().toLowerCase() : name.trim())
    .filter(name => name !== ''))
  for (const segment of split.segments) {
    let cursor = 0
    while (cursor < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(segment[cursor] ?? '')) cursor += 1
    const first = segment[cursor]
    if (first === undefined) return { readOnly: false, reason: 'assignment-only command' }
    const rawCommand = first.includes('/') ? first.slice(first.lastIndexOf('/') + 1) : first
    const args = segment.slice(cursor + 1)
    if (!isAllowlisted(rawCommand, allowed, dialect)) return { readOnly: false, reason: `unknown command ${rawCommand}` }
    const commandName = dialect === 'pwsh' ? rawCommand.toLowerCase() : rawCommand
    const problem = segmentProblem(segment, commandName, args, allowed, dialect)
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
  /** Hub MCP read-only allow-list (raw or prefixed names; default {@link DEFAULT_HUB_READ_ONLY_TOOLS}). */
  readonly hubReadOnlyTools?: readonly string[]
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
  if (call.readOnlyHint !== false && matchesHubReadOnlyTool(name, settings.hubReadOnlyTools ?? DEFAULT_HUB_READ_ONLY_TOOLS)) {
    return { writeClass: false, reason: 'hub MCP read-only allowlist' }
  }
  if (SHELL_TOOLS.has(name)) {
    const command = shellCommandOf(call.arguments)
    if (command === undefined) return { writeClass: true, reason: 'shell call without a readable command' }
    const dialect: ShellCommandDialect = name === 'pwsh' ? 'pwsh' : 'posix'
    const parsed = classifyShellCommand(command, settings.readOnlyCommands ?? DEFAULT_READ_ONLY_COMMANDS, dialect)
    return { writeClass: !parsed.readOnly, reason: `shell: ${parsed.reason}` }
  }
  if (WRITE_CLASS_SET.has(name)) return { writeClass: true, reason: 'write-class tool' }
  if (name.startsWith('mcp__')) return { writeClass: true, reason: 'MCP tool without readOnlyHint' }
  return { writeClass: true, reason: 'unknown tool' }
}

/** Tool definition fields that declare read-only intent (MCP annotations / script manifest). */
export interface ToolDefinitionReadOnlyLike {
  readonly readOnly?: unknown
  readonly annotations?: Record<string, unknown> | undefined
}

/** Read-only metadata guaranteed for every `tools.list` entry (doc 120 C5). */
export interface ToolReadOnlyMetadata {
  readonly readOnly: boolean
  readonly readOnlyHint?: boolean
}

/**
 * Derive the read-only metadata for one tool: a declared MCP/scipt hint wins,
 * MCP tools without a hint are conservative, and the built-in read-only
 * classification table covers the rest. Unknown tools are explicitly `false`.
 * @param name - tool name.
 * @param definition - live definition (annotations/readOnly), when available.
 * @param readOnlyTools - shipped/configured read-only patterns.
 * @returns guaranteed readOnly plus the declared hint when one exists.
 */
export function toolReadOnlyMetadata(
  name: string,
  definition?: ToolDefinitionReadOnlyLike | undefined,
  readOnlyTools: readonly string[] = DEFAULT_READ_ONLY_TOOLS,
  hubReadOnlyTools: readonly string[] = DEFAULT_HUB_READ_ONLY_TOOLS,
): ToolReadOnlyMetadata {
  const hintValue = definition?.annotations?.readOnlyHint
  if (hintValue === true || definition?.readOnly === true) return { readOnly: true, readOnlyHint: true }
  if (hintValue === false || definition?.readOnly === false) return { readOnly: false, readOnlyHint: false }
  if (matchesHubReadOnlyTool(name, hubReadOnlyTools)) return { readOnly: true }
  if (name.startsWith('mcp__')) return { readOnly: false }
  if (name === 'mcp') return { readOnly: false }
  // Built-in table: read-only patterns; write-class and unknown tools stay false.
  const readOnly = !WRITE_CLASS_SET.has(name) && readOnlyTools.some(pattern => matchesToolPattern(name, pattern))
  return { readOnly }
}

/** Parse an explicit model declaration like `effects: none` in the final answer. */
export function parseDeclaredEffect(text: string): 'none' | 'applied' | 'unknown' | undefined {
  const match = /\beffects\b["'`]?\s*(?:[:=]|is)\s*["'`]?(none|applied|unknown)\b/iu.exec(text)
  if (match === null) return undefined
  const value = (match[1] ?? '').toLowerCase()
  return value === 'none' || value === 'applied' || value === 'unknown' ? value : undefined
}
