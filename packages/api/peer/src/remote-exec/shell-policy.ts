// oxlint-disable typescript/no-non-null-assertion -- parser ported from the tested Jarvis policy
// oxlint-disable typescript/restrict-plus-operands -- parser ported from the tested Jarvis policy
/**
 * Shared shell-command parser for destructive commands.
 *
 * Moved from the Jarvis peer policy so the peer API and Jarvis use one tested
 * parser instead of separate regex lists. It is a guard against accidents,
 * not a security boundary: a determined caller can obfuscate a command past
 * any parser.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/shell-policy
 */

const SHELL_PROGRAMS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'ash', 'mksh'])
interface WrapperSpec {
  readonly valueOptions: ReadonlySet<string>
  readonly positionalArgs: number
}
const WRAPPER_SPECS: Readonly<Record<string, WrapperSpec>> = {
  sudo: {
    valueOptions: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-R', '-r', '-T', '-t', '-U', '--user', '--group', '--close-from', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user']),
    positionalArgs: 0,
  },
  doas: { valueOptions: new Set(['-u', '-C']), positionalArgs: 0 },
  env: { valueOptions: new Set(['-u', '-C', '--unset', '--chdir']), positionalArgs: 0 },
  nohup: { valueOptions: new Set(), positionalArgs: 0 },
  time: { valueOptions: new Set(['-f', '-o', '--format', '--output']), positionalArgs: 0 },
  xargs: {
    valueOptions: new Set(['-a', '-d', '-n', '-s', '-E', '-I', '-L', '-P', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars']),
    positionalArgs: 0,
  },
  command: { valueOptions: new Set(), positionalArgs: 0 },
  exec: { valueOptions: new Set(['-a']), positionalArgs: 0 },
  builtin: { valueOptions: new Set(), positionalArgs: 0 },
  busybox: { valueOptions: new Set(), positionalArgs: 0 },
  timeout: { valueOptions: new Set(['-s', '-k', '--signal', '--kill-after']), positionalArgs: 1 },
  nice: { valueOptions: new Set(['-n', '--adjustment']), positionalArgs: 0 },
  ionice: { valueOptions: new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid']), positionalArgs: 0 },
  stdbuf: { valueOptions: new Set(['-i', '-o', '-e', '--input', '--output', '--error']), positionalArgs: 0 },
  setsid: { valueOptions: new Set(), positionalArgs: 0 },
  ssh: {
    valueOptions: new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']),
    positionalArgs: 1,
  },
}
const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'])
const DOCKER_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['--context', '-H', '--host', '--config', '-c', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey'])
const DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['--context', '-H', '--host', '--config', '-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory'])
const SHELL_KEYWORDS: ReadonlySet<string> = new Set([
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'for', 'case', 'in', 'fi', 'done', 'esac', 'function', 'select', '!',
])
const HELP_FLAGS: ReadonlySet<string> = new Set(['--help', '-?', '/?', 'help'])
const SQL_DROP = /\bdrop\s+(?:database|table)\b/iu

/** Basename of a program path, lowercased, with a Windows .exe suffix removed. */
function programName(token: string): string {
  const parts = token.split(/[\\/]/u)
  const base = parts[parts.length - 1] ?? token
  return base.toLowerCase().replace(/\.exe$/u, '')
}

/** Whether every argument is a help flag (so the command only prints usage). */
function helpOnly(args: readonly string[]): boolean {
  return args.length > 0 && args.every(arg => HELP_FLAGS.has(arg.toLowerCase()))
}

/**
 * Whether an option token consumes the next token as its value (handles attached
 * forms). Short options are case-sensitive: `sudo -H` is a flag, `sudo -h` takes a host.
 */
function optionConsumesNext(arg: string, valueOptions: ReadonlySet<string>): boolean {
  if (arg.startsWith('--')) {
    if (arg.includes('=')) return false
    return valueOptions.has(arg)
  }
  if (!arg.startsWith('-') || arg === '-') return false
  for (let index = 1; index < arg.length; index += 1) {
    const option = `-${arg[index]!}`
    if (valueOptions.has(option)) return index === arg.length - 1
  }
  return false
}

/** Skip a wrapper's options and leading positional arguments. */
function skipWrapperOptions(tokens: readonly string[], start: number, spec: WrapperSpec): number {
  let i = start
  while (i < tokens.length) {
    const arg = tokens[i]!
    if (arg === '--') { i += 1; break }
    if (!arg.startsWith('-') || arg === '-') break
    i += 1
    if (optionConsumesNext(arg, spec.valueOptions) && i < tokens.length) i += 1
  }
  for (let count = 0; count < spec.positionalArgs && i < tokens.length; count += 1) i += 1
  return i
}

/** Strip leading shell keywords and wrappers/assignments to the real program. */
function stripWrappers(tokens: readonly string[]): { readonly tokens: string[]; readonly viaXargs: boolean; readonly viaSsh: boolean } {
  let i = 0
  let viaXargs = false
  let viaSsh = false
  while (i < tokens.length) {
    const token = tokens[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) { i += 1; continue }
    const prog = programName(token)
    if (prog === 'busybox') { i += 1; continue }
    const spec = WRAPPER_SPECS[prog]
    if (spec === undefined) break
    if (prog === 'xargs') viaXargs = true
    if (prog === 'ssh') viaSsh = true
    i += 1
    i = skipWrapperOptions(tokens, i, spec)
  }
  return { tokens: tokens.slice(i), viaXargs, viaSsh }
}

/** Skip global options before a subcommand (git/docker/docker-compose). */
function stripGlobalOptions(args: readonly string[], valueOptions: ReadonlySet<string>): string[] {
  let i = 0
  while (i < args.length) {
    const arg = args[i]!
    if (arg === '--') { i += 1; break }
    if (!arg.startsWith('-') || arg === '-') break
    i += 1
    if (optionConsumesNext(arg, valueOptions) && i < args.length) i += 1
  }
  return args.slice(i)
}

/** Whether a path names a raw block device (not /dev/null, stdio or tty). */
function isRawBlockDevice(token: string): boolean {
  const lower = token.toLowerCase()
  if (lower === '/dev/null' || lower === '/dev/stdout' || lower === '/dev/stderr' || lower === '/dev/tty') return false
  if (lower.startsWith('/dev/sd') || lower.startsWith('/dev/nvme') || lower.startsWith('/dev/hd')
    || lower.startsWith('/dev/vd') || lower.startsWith('/dev/mmcblk') || lower.startsWith('/dev/disk')
    || lower.startsWith('/dev/rdisk')) return true
  return lower.includes('physicaldrive')
}

/** Whether any token redirects output onto a raw block device. */
function redirectsToRawDevice(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token === '>' || token === '>>' || token === '>|') {
      const target = tokens[i + 1]
      if (target !== undefined && isRawBlockDevice(target)) return true
      continue
    }
    const match = /(?:^|[0-9&])(?:>>|>\||>)(.+)$/u.exec(token)
    if (match !== null && isRawBlockDevice(match[1]!)) return true
  }
  return false
}

/** Find the matching `)` for a `$(` starting at openIndex (linear scan). */
function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0
  let i = openIndex
  let quote: string | undefined
  while (i < text.length) {
    const ch = text[i]!
    if (quote !== undefined) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { i += 2; continue }
      if (ch === quote) quote = undefined
      i += 1
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; i += 1; continue }
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return text.length - 1
}

/** One parsed simple command with its heredoc/here-string stdin. */
interface ParsedCommand {
  readonly tokens: string[]
  readonly heredocs: string[]
  readonly hereStrings: string[]
}

/** Whether a simple command (after wrappers) is destructive. */
function isDestructiveSimple(
  rawTokens: readonly string[],
  heredocs: readonly string[],
  hereStrings: readonly string[],
  depth: number,
  stdinText: string | undefined,
  pipedFrom: ParsedCommand | undefined,
): boolean {
  let tokens = [...rawTokens]
  while (tokens.length > 0 && SHELL_KEYWORDS.has(tokens[0]!.toLowerCase())) tokens.shift()
  if (tokens.length === 0) return false
  // `command -v rm` only prints the path; it does not run rm.
  if (programName(tokens[0]!) === 'command' && ['-v', '-V'].includes(tokens[1] ?? '')) return false
  const stripped = stripWrappers(tokens)
  tokens = stripped.tokens
  if (tokens.length === 0) return false
  if (stripped.viaSsh && tokens.length === 1) return analyzeShellText(tokens[0]!, depth + 1)
  if (redirectsToRawDevice(tokens)) return true
  const program = programName(tokens[0]!)
  const args = tokens.slice(1)
  const argsLower = args.map(arg => arg.toLowerCase())

  if (SHELL_PROGRAMS.has(program)) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!
      const lower = arg.toLowerCase()
      if (lower === '-c' || (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes('c'))) {
        const script = args[index + 1]
        return script !== undefined && analyzeShellText(script, depth + 1)
      }
    }
    for (const body of heredocs) if (analyzeShellText(body, depth + 1)) return true
    for (const body of hereStrings) if (analyzeShellText(body, depth + 1)) return true
    if (pipedFrom !== undefined) {
      const fromProgram = pipedFrom.tokens.length === 0 ? '' : programName(pipedFrom.tokens[0]!)
      if (fromProgram === 'echo' || fromProgram === 'printf') {
        if (analyzeShellText(pipedFrom.tokens.slice(1).join(' '), depth + 1)) return true
      }
      for (const body of pipedFrom.heredocs) if (analyzeShellText(body, depth + 1)) return true
      for (const body of pipedFrom.hereStrings) if (analyzeShellText(body, depth + 1)) return true
    }
    if (stdinText !== undefined && analyzeShellText(stdinText, depth + 1)) return true
    return false
  }
  if (program === 'eval') return analyzeShellText(args.join(' '), depth + 1)
  if (program === 'cmd') {
    for (let index = 0; index < args.length; index += 1) {
      if (['/c', '/k'].includes(argsLower[index]!)) {
        const script = args[index + 1]
        return script !== undefined && analyzeShellText(script, depth + 1)
      }
    }
    return stdinText !== undefined && analyzeShellText(stdinText, depth + 1)
  }
  if (program === 'powershell' || program === 'pwsh') {
    for (let index = 0; index < args.length; index += 1) {
      const lower = argsLower[index]!
      if (lower === '-command' || lower === '-c' || lower === '-com' || lower === '-comm' || lower === '-comma' || lower === '-comman') {
        const script = args[index + 1]
        return script !== undefined && analyzeShellText(script, depth + 1)
      }
    }
    return stdinText !== undefined && analyzeShellText(stdinText, depth + 1)
  }
  if (program === 'rm') return (args.length === 0 && stripped.viaXargs) || (args.length > 0 && !helpOnly(args))
  if (['rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri'].includes(program)) {
    return (args.length === 0 && stripped.viaXargs) || (args.length > 0 && !helpOnly(args))
  }
  if (program === 'tee') return args.some(isRawBlockDevice)
  if (['clear-disk', 'format-volume', 'diskpart'].includes(program)) return !helpOnly(args)
  if (program === 'diskutil') return argsLower.some(arg => arg.startsWith('erase'))
  if (program === 'dd') return argsLower.some(arg => arg.startsWith('of='))
  if (program === 'mkfs' || program.startsWith('mkfs.')) return !helpOnly(args)
  if (['wipe', 'wipefs', 'shred', 'truncate'].includes(program)) return args.length > 0 && !helpOnly(args)
  if (program === 'format') return argsLower.some(arg => /^[a-z]:/u.test(arg))
  if (program === 'find') {
    return argsLower.includes('-delete')
      || argsLower.some((arg, index) => (arg === '-exec' || arg === '-execdir')
        && index + 1 < argsLower.length
        && ['rm', 'shred', 'unlink'].includes(programName(argsLower[index + 1]!)))
  }
  if (['apt', 'apt-get', 'dnf', 'yum', 'pacman', 'apk'].includes(program)) {
    return argsLower.some(arg => ['remove', 'purge', 'autoremove', 'erase'].includes(arg))
  }
  if (['pip', 'pip3', 'npm', 'pnpm', 'yarn', 'conda', 'brew', 'cargo', 'gem', 'go', 'winget', 'choco', 'scoop'].includes(program)) {
    return argsLower.some(arg => ['uninstall', 'remove', 'purge'].includes(arg))
  }
  if (program === 'dsh') return argsLower[0] === 'uninstall'
  if (program === 'uninstall') return args.length > 0 && !helpOnly(args)
  if (program === 'docker') {
    const dockerLower = stripGlobalOptions(args, DOCKER_GLOBAL_VALUE_OPTIONS).map(arg => arg.toLowerCase())
    if (['rm', 'rmi'].includes(dockerLower[0] ?? '')) return true
    if (dockerLower[0] === 'system' && dockerLower[1] === 'prune') return true
    if (dockerLower[0] === 'volume' && dockerLower[1] === 'rm') return true
    return dockerLower[0] === 'compose' && dockerLower[1] === 'down' && (dockerLower.includes('-v') || dockerLower.includes('--volumes'))
  }
  if (program === 'docker-compose') {
    const composeLower = stripGlobalOptions(args, DOCKER_COMPOSE_GLOBAL_VALUE_OPTIONS).map(arg => arg.toLowerCase())
    return composeLower[0] === 'down' && (composeLower.includes('-v') || composeLower.includes('--volumes'))
  }
  if (program === 'git') {
    const gitArgs = stripGlobalOptions(args, GIT_GLOBAL_VALUE_OPTIONS)
    const gitLower = gitArgs.map(arg => arg.toLowerCase())
    if (gitLower[0] === 'clean' && gitLower.some(arg => arg.startsWith('-') && arg.includes('f'))) return true
    if (gitLower[0] === 'reset' && gitLower.includes('--hard')) return true
    if (gitLower[0] === 'checkout' && gitLower.includes('--')) return true
    if (gitLower[0] === 'branch' && gitArgs.some(arg => arg === '-D' || arg === '--force' || arg === '-f')) return true
    return gitLower[0] === 'push' && gitLower.some(arg => arg === '-f' || arg === '--force' || arg === '--force-with-lease' || arg.startsWith('--force-with-lease='))
  }
  if (['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd'].includes(program)) {
    if (args.some(arg => SQL_DROP.test(arg))) return true
    if (heredocs.some(body => SQL_DROP.test(body))) return true
    if (hereStrings.some(body => SQL_DROP.test(body))) return true
    if (stdinText !== undefined && SQL_DROP.test(stdinText)) return true
    if (pipedFrom !== undefined) {
      const fromProgram = pipedFrom.tokens.length === 0 ? '' : programName(pipedFrom.tokens[0]!)
      if ((fromProgram === 'echo' || fromProgram === 'printf') && SQL_DROP.test(pipedFrom.tokens.slice(1).join(' '))) return true
      if (pipedFrom.heredocs.some(body => SQL_DROP.test(body))) return true
      if (pipedFrom.hereStrings.some(body => SQL_DROP.test(body))) return true
    }
    return false
  }
  return false
}

/**
 * Split a shell script into simple commands and judge each one. Linear in the
 * input length; nested substitutions and shell -c strings are bounded by depth.
 */
export function analyzeShellText(text: string, depth: number, stdinText?: string): boolean {
  if (depth > 8) return false
  const n = text.length
  let i = 0
  let current: ParsedCommand = { tokens: [], heredocs: [], hereStrings: [] }
  let token = ''
  let hasToken = false
  let pendingHeredocDelims: string[] = []
  let pipedFrom: ParsedCommand | undefined
  const flushToken = (): void => {
    if (hasToken) { current.tokens.push(token); token = ''; hasToken = false }
  }
  const finishCommand = (pipe: boolean): boolean => {
    flushToken()
    const cmd = current
    if (cmd.tokens.length > 0 && isDestructiveSimple(cmd.tokens, cmd.heredocs, cmd.hereStrings, depth, stdinText, pipedFrom)) return true
    pipedFrom = pipe ? cmd : undefined
    current = { tokens: [], heredocs: [], hereStrings: [] }
    return false
  }
  while (i < n) {
    const ch = text[i]!
    if (ch === '#' && !hasToken && (i === 0 || /[\s;&|()]/u.test(text[i - 1]!))) {
      while (i < n && text[i] !== '\n') i += 1
      continue
    }
    if (ch === "'") {
      i += 1
      while (i < n && text[i] !== "'") { token += text[i]; i += 1 }
      if (i < n) i += 1
      hasToken = true
      continue
    }
    if (ch === '"') {
      i += 1
      while (i < n && text[i] !== '"') {
        const c = text[i]!
        if (c === '\\' && i + 1 < n) { token += text[i + 1]; i += 2; continue }
        if (c === '$' && text[i + 1] === '(') {
          const end = findMatchingParen(text, i + 1)
          if (analyzeShellText(text.slice(i + 2, end), depth + 1)) return true
          i = end + 1
          continue
        }
        if (c === '`') {
          const end = text.indexOf('`', i + 1)
          const inner = end === -1 ? text.slice(i + 1) : text.slice(i + 1, end)
          if (analyzeShellText(inner, depth + 1)) return true
          i = end === -1 ? n : end + 1
          continue
        }
        token += c
        i += 1
      }
      if (i < n) i += 1
      hasToken = true
      continue
    }
    if (ch === '\\' && i + 1 < n) { token += text[i + 1]; hasToken = true; i += 2; continue }
    if (ch === '$' && text[i + 1] === '(') {
      const end = findMatchingParen(text, i + 1)
      if (analyzeShellText(text.slice(i + 2, end), depth + 1)) return true
      i = end + 1
      continue
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      const inner = end === -1 ? text.slice(i + 1) : text.slice(i + 1, end)
      if (analyzeShellText(inner, depth + 1)) return true
      i = end === -1 ? n : end + 1
      continue
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      flushToken()
      i += 2
      if (text[i] === '-') i += 1
      while (i < n && (text[i] === ' ' || text[i] === '\t')) i += 1
      let delim = ''
      if (text[i] === "'" || text[i] === '"') {
        const quote = text[i]!
        i += 1
        while (i < n && text[i] !== quote) { delim += text[i]; i += 1 }
        if (i < n) i += 1
      } else {
        while (i < n && !/[\s;&|<>()]/u.test(text[i]!)) { delim += text[i]; i += 1 }
      }
      if (delim !== '') pendingHeredocDelims.push(delim)
      continue
    }
    if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') {
      flushToken()
      i += 3
      while (i < n && (text[i] === ' ' || text[i] === '\t')) i += 1
      let value = ''
      if (text[i] === "'" || text[i] === '"') {
        const quote = text[i]!
        i += 1
        while (i < n && text[i] !== quote) { value += text[i]; i += 1 }
        if (i < n) i += 1
      } else {
        while (i < n && !/[\s;&|<>()]/u.test(text[i]!)) { value += text[i]; i += 1 }
      }
      current.hereStrings.push(value)
      continue
    }
    if (ch === '\n') {
      if (pendingHeredocDelims.length > 0) {
        i += 1
        for (const delim of pendingHeredocDelims) {
          let body = ''
          while (i < n) {
            const lineEnd = text.indexOf('\n', i)
            const line = lineEnd === -1 ? text.slice(i) : text.slice(i, lineEnd)
            i = lineEnd === -1 ? n : lineEnd + 1
            if (line.trim() === delim) break
            body += `${line}\n`
          }
          current.heredocs.push(body)
        }
        pendingHeredocDelims = []
      } else {
        i += 1
      }
      if (finishCommand(false)) return true
      continue
    }
    // `>|` is a redirect that overrides noclobber, not a pipe.
    if (ch === '|' && hasToken && token.endsWith('>')) { token += ch; i += 1; continue }
    // Braces group commands only as standalone words; `{}` and `a{b,c}` are arguments.
    const groupingBrace = (ch === '{' || ch === '}') && !hasToken && (i + 1 >= n || /[\s;&|)]/u.test(text[i + 1]!))
    if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || groupingBrace) {
      const isPipe = ch === '|' && text[i + 1] !== '|'
      i += 1
      while (i < n && (text[i] === '&' || text[i] === '|' || text[i] === ';')) i += 1
      if (finishCommand(isPipe)) return true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') { flushToken(); i += 1; continue }
    token += ch
    hasToken = true
    i += 1
  }
  return finishCommand(false)
}

/** Whether a peer_exec command is destructive (deletes data, wipes or uninstalls). */
export function destructiveCommandOf(args: Record<string, unknown>): string | undefined {
  const stdinText = typeof args.stdin === 'string' && args.stdin.trim() !== '' ? args.stdin : undefined
  const command = typeof args.command === 'string' && args.command.trim() !== '' ? args.command : undefined
  if (command !== undefined && analyzeShellText(command, 0, stdinText)) return command
  const script = typeof args.script === 'string' && args.script.trim() !== '' ? args.script : undefined
  if (script !== undefined && analyzeShellText(script, 0)) return script
  for (const key of ['args', 'argv'] as const) {
    const value = args[key]
    if (!Array.isArray(value)) continue
    const parts = value.filter((item): item is string => typeof item === 'string')
    if (parts.length === 0) continue
    if (parts.length === 1 && /\s/u.test(parts[0]!)) {
      if (analyzeShellText(parts[0]!, 0, stdinText)) return parts[0]!
    } else if (isDestructiveSimple(parts, [], [], 0, stdinText, undefined)) {
      return parts.join(' ')
    }
  }
  return undefined
}
