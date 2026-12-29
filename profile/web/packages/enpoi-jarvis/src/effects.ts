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
import { awkProgramProblem, longOptions, readOptions, sedScriptProblem, type OptionSpec } from './shell-readers.ts'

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
  // Accepted only in their reading forms; see COMMAND_RULES.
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
function splitShellSegments(command: string, dialect: ShellCommandDialect): { segments: string[][]; problem?: string } {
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
      if (dialect === 'posix' && token.endsWith('$')) return problem('escaped quoting')
      token += command.slice(index + 1, end)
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
        if (inner === '\\' && dialect === 'posix' && cursor + 1 < command.length) {
          cursor += 1
          const escaped = command[cursor] ?? ''
          // Inside double quotes a backslash only escapes these characters.
          if (escaped !== '\n') value += '$`"\\'.includes(escaped) ? escaped : `\\${escaped}`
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
    if (char === '#' && !inToken) {
      const end = command.indexOf('\n', index)
      if (end < 0) break
      index = end - 1
      continue
    }
    // PowerShell has no backslash escape; there it is a path separator.
    if (char === '\\' && dialect === 'posix' && index + 1 < command.length) {
      index += 1
      if (command[index] === '\n') continue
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

/** Folders whose programs are the ones the allowlist names. */
const SYSTEM_FOLDERS: ReadonlySet<string> = new Set(['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/local/bin', 'c:/windows/system32'])

/** Variables that only change how output looks. */
const DISPLAY_VARIABLE = /^(?:LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR|COLUMNS|LINES|TERM|GIT_OPTIONAL_LOCKS)$/u
/** Variables that name a program to page output through. */
const PAGER_VARIABLE = /^(?:[A-Z]+_)?PAGER$/u

/** Why a `NAME=value` prefix may change what the command does. */
function assignmentProblem(assignment: string): string | undefined {
  const equals = assignment.indexOf('=')
  const name = assignment.slice(0, equals)
  if (DISPLAY_VARIABLE.test(name)) return undefined
  if (PAGER_VARIABLE.test(name) && ['', 'cat'].includes(assignment.slice(equals + 1))) return undefined
  return `variable ${name} may change what runs`
}

/** The allowlist name of a command word, or undefined when it is not an allowed program. */
function allowedCommand(word: string, allowed: ReadonlySet<string>, dialect: ShellCommandDialect): string | undefined {
  const path = dialect === 'pwsh' ? word.toLowerCase().replaceAll('\\', '/') : word
  const slash = path.lastIndexOf('/')
  if (slash >= 0 && !SYSTEM_FOLDERS.has(path.slice(0, slash))) return undefined
  const name = path.slice(slash + 1)
  return allowed.has(name) ? name : undefined
}

const SED_OPTIONS: OptionSpec = {
  flags: 'nErsuzb', values: 'ef', optional: 'i',
  long: longOptions('quiet silent debug follow-symlinks null-data zero-terminated posix regexp-extended separate sandbox unbuffered binary',
    'expression file line-length', 'in-place'),
}
const SORT_OPTIONS: OptionSpec = {
  flags: 'bdfghiMnRrVcCmsuz', values: 'kStTo',
  long: longOptions('ignore-leading-blanks dictionary-order ignore-case general-numeric-sort human-numeric-sort ignore-nonprinting month-sort numeric-sort random-sort reverse version-sort debug merge stable unique zero-terminated',
    'random-source sort batch-size compress-program files0-from key output buffer-size field-separator temporary-directory parallel', 'check'),
}
const UNIQ_OPTIONS: OptionSpec = {
  flags: 'cdDuiz', values: 'fsw',
  long: longOptions('count repeated ignore-case unique zero-terminated', 'skip-fields skip-chars check-chars', 'all-repeated group'),
}
const DATE_OPTIONS: OptionSpec = {
  flags: 'uR', values: 'dfrs', optional: 'I',
  long: longOptions('debug resolution rfc-email rfc-822 rfc-2822 utc universal uct', 'date file reference rfc-3339 set', 'iso-8601'),
}
const FILE_OPTIONS: OptionSpec = {
  flags: 'bcdEhikLlnNrsSzZ0vCp', values: 'eFfmP',
  long: longOptions('brief checking-printout compile debug extension apple mime mime-type mime-encoding keep-going list dereference no-dereference no-buffer no-pad print0 preserve-date raw special-files no-sandbox uncompress uncompress-noreport',
    'exclude exclude-quiet files-from separator magic-file parameter'),
}
const AWK_OPTIONS: OptionSpec = {
  flags: 'bnrPS', values: 'Fve', stopAtOperand: true,
  long: longOptions('characters-as-bytes non-decimal-data re-interval posix sandbox traditional', 'field-separator assign source'),
}
const ENV_OPTIONS: OptionSpec = {
  flags: 'i0v', values: 'uC', stopAtOperand: true,
  long: longOptions('ignore-environment null debug', 'unset chdir'),
}
const XARGS_OPTIONS: OptionSpec = {
  flags: '0oprtx', values: 'adEILnPs', optional: 'eil', stopAtOperand: true,
  long: longOptions('null open-tty interactive no-run-if-empty verbose exit show-limits',
    'arg-file delimiter max-args max-procs max-chars', 'eof replace max-lines'),
}

/** Everything a command rule needs besides its own arguments. */
interface RuleContext {
  readonly allowed: ReadonlySet<string>
  readonly dialect: ShellCommandDialect
}

type CommandRule = (args: readonly string[], context: RuleContext) => string | undefined

/** Whether an argument is a refused long option, written in full or shortened. */
function isRefusedLongOption(arg: string, refused: readonly string[], reading: readonly string[] = []): boolean {
  const name = arg.split('=', 1)[0] ?? arg
  return name.length > 2 && name.startsWith('--') && !reading.includes(name) && refused.some(option => option.startsWith(name))
}

/** A rule for commands where only some options write. */
function refusing(spec: OptionSpec, refused: readonly string[], reason: string): CommandRule {
  return (args) => {
    const read = readOptions(args, spec)
    if (read.problem !== undefined) return read.problem
    return read.options.some(option => refused.includes(option.name)) ? reason : undefined
  }
}

const sortRule = refusing(SORT_OPTIONS, ['o', 'output', 'T', 'temporary-directory', 'compress-program'], 'sort writes a file or runs a program')
const PWSH_SORT_PARAMETERS = ['-property', '-descending', '-unique', '-top', '-bottom', '-stable', '-casesensitive', '-culture', '-inputobject']

/**
 * Allowlisted commands whose arguments can make them write or run something
 * else. A command without an entry here only reads, whatever its arguments.
 */
const COMMAND_RULES: Readonly<Record<string, CommandRule>> = {
  tee: () => 'tee writes files',
  find: args => args.some(arg => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(arg))
    ? 'find with a write or exec action'
    : undefined,
  sed: (args) => {
    const read = readOptions(args, SED_OPTIONS)
    if (read.problem !== undefined) return read.problem
    if (read.options.some(option => option.name === 'i' || option.name === 'in-place')) return 'sed in-place edit'
    if (read.options.some(option => option.name === 'f' || option.name === 'file')) return 'sed script file is not checked'
    const scripts = read.options.filter(option => option.name === 'e' || option.name === 'expression').map(option => option.value ?? '')
    return sedScriptProblem(scripts.length > 0 ? scripts.join('\n') : read.operands[0] ?? '')
  },
  awk: (args) => {
    const read = readOptions(args, AWK_OPTIONS)
    if (read.problem !== undefined) return read.problem
    const sources = read.options.filter(option => option.name === 'e' || option.name === 'source').map(option => option.value ?? '')
    return awkProgramProblem(sources.length > 0 ? sources.join('\n') : read.operands[0] ?? '')
  },
  git: (args) => {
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
    return args.slice(cursor + 1).some(arg => isRefusedLongOption(arg, ['--output', '--ext-diff', '--textconv'], ['--text']))
      ? 'git option writes a file or runs a program'
      : undefined
  },
  command: args => args[0] === '-v' || args[0] === '-V' ? undefined : 'command runs another command',
  ss: args => args.some(arg => isRefusedLongOption(arg, ['--kill', '--diag']) || /^-[A-Za-z]*[KD]/u.test(arg))
    ? 'ss closes sockets or writes a file'
    : undefined,
  systemctl: (args) => {
    // An option before the subcommand can take the next word as its value, which would hide the real subcommand.
    const sub = args.find(arg => !['--user', '--system', '--no-pager'].includes(arg))
    const reading = ['status', 'show', 'cat', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-timers']
    return sub === undefined || !reading.includes(sub) ? `systemctl ${sub ?? 'without a subcommand'} is not read-only` : undefined
  },
  journalctl: args => args.some(arg => isRefusedLongOption(arg, [
    '--vacuum-size', '--vacuum-files', '--vacuum-time', '--rotate', '--flush', '--sync', '--relinquish-var',
    '--smart-relinquish-var', '--setup-keys', '--update-catalog', '--cursor-file',
  ])) ? 'journalctl changes the journal or writes a file' : undefined,
  date: (args) => {
    const read = readOptions(args, DATE_OPTIONS)
    if (read.problem !== undefined) return read.problem
    return read.options.some(option => option.name === 's' || option.name === 'set') || read.operands.some(operand => !operand.startsWith('+'))
      ? 'date sets the clock'
      : undefined
  },
  sort: (args, { dialect }) => {
    // In PowerShell `sort` is Sort-Object, which has no writing parameter.
    if (dialect === 'pwsh' && args.every(arg => !arg.startsWith('-')
      || arg.length > 2 && PWSH_SORT_PARAMETERS.some(parameter => parameter.startsWith(arg.toLowerCase())))) return undefined
    return sortRule(args, { allowed: new Set(), dialect })
  },
  uniq: (args) => {
    const read = readOptions(args, UNIQ_OPTIONS)
    if (read.problem !== undefined) return read.problem
    return read.operands.length > 1 ? 'uniq output file' : undefined
  },
  // -C compiles a magic file; -p sets the access time back.
  file: refusing(FILE_OPTIONS, ['C', 'compile', 'p', 'preserve-date'], 'file writes a magic file or file times'),
  // -R runs tree again in each folder and writes 00Tree.html there.
  tree: args => args.some(arg => /^-[A-Za-z]*[oR]/u.test(arg) || isRefusedLongOption(arg, ['--output'])) ? 'tree writes files' : undefined,
  rg: args => args.some(arg => ['--pre', '--hostname-bin'].includes(arg.split('=', 1)[0] ?? '')) ? 'rg runs a program' : undefined,
  env: (args, context) => {
    const read = readOptions(args, ENV_OPTIONS)
    if (read.problem !== undefined) return read.problem
    return segmentProblem(read.operands, context, true)
  },
  xargs: (args, { allowed, dialect }) => {
    const read = readOptions(args, XARGS_OPTIONS)
    if (read.problem !== undefined) return read.problem
    const child = read.operands[0] ?? 'echo'
    const replaced = read.options.filter(option => ['I', 'i', 'replace'].includes(option.name)).map(option => option.value ?? '{}')
    if (replaced.some(text => child.includes(text))) return 'xargs takes the command from its input'
    const name = allowedCommand(child, allowed, dialect)
    if (name === undefined) return `unknown command ${child}`
    // The input can add any argument, so only commands that always read are safe.
    return Object.hasOwn(COMMAND_RULES, name) ? `xargs may pass writing arguments to ${name}` : undefined
  },
}

/**
 * Why one simple command may write: variable prefixes, the program, then its
 * own arguments.
 * @param words - the words of one shell segment.
 * @param context - allowlist and dialect.
 * @param bare - whether words without a command are fine (`env` prints them).
 */
function segmentProblem(words: readonly string[], context: RuleContext, bare = false): string | undefined {
  let cursor = 0
  for (; /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[cursor] ?? ''); cursor += 1) {
    const problem = assignmentProblem(words[cursor] ?? '')
    if (problem !== undefined) return problem
  }
  const word = words[cursor]
  if (word === undefined) return bare ? undefined : 'assignment-only command'
  const name = allowedCommand(word, context.allowed, context.dialect)
  if (name === undefined) return `unknown command ${word}`
  return Object.hasOwn(COMMAND_RULES, name) ? COMMAND_RULES[name]?.(words.slice(cursor + 1), context) : undefined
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
  const split = splitShellSegments(trimmed, dialect)
  if (split.problem !== undefined) return { readOnly: false, reason: split.problem }
  if (split.segments.length === 0) return { readOnly: false, reason: 'no command' }
  const source = dialect === 'pwsh'
    ? [...DEFAULT_PWSH_READ_ONLY_COMMANDS, ...allowedCommands]
    : allowedCommands
  const allowed = new Set(source
    .map(name => dialect === 'pwsh' ? name.trim().toLowerCase() : name.trim())
    .filter(name => name !== ''))
  for (const segment of split.segments) {
    const problem = segmentProblem(segment, { allowed, dialect })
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
