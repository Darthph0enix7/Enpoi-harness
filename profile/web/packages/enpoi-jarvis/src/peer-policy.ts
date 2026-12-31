/**
 * Jarvis peer-tool policy (doc 120 C1 / lane w113 2a).
 *
 * The Jarvis worker uses the operator's own peer interconnect (sessions,
 * asks, discovery) without local approval prompts, bounded by an allowed
 * device list and an allowed workspace list. The shipped default is the
 * local `self` target plus every paired device, and the operator's home
 * directory (`~`). Destructive peer-admin tools (native exec, filesystem
 * write, settings change, update/restart) always ask unless the operator
 * explicitly opts in through `peer.allowDestructive` or an operator
 * permission row.
 *
 * This module is pure over its inputs (settings, pairing document path, tool
 * arguments) so it can be unit-tested and reused by both the capability
 * policy seam and the Jarvis plugin status surface.
 */
import { homedir } from 'node:os'
import { isAbsolute, normalize, resolve, sep } from 'node:path'
import { withLocalPeer } from '@deepseek-ai/dsh-api-peer'
import { readPairingDocument, loadCallerPairing, dialAlias } from '../../enpoi-peer-bridge/src/pairings.ts'
import { PeerClient } from '../../enpoi-peer-bridge/src/peer-client.ts'

/** Jarvis peer policy settings (`peer` in the enpoi-jarvis settings). */
export interface PeerPolicySettings {
  readonly allowedDevices?: readonly string[]
  readonly allowedWorkspaces?: readonly string[]
  readonly allowDestructive?: boolean
}

/** Resolved policy with concrete device/workspace lists. */
export interface ResolvedPeerPolicy {
  /** Allowed device aliases/names (always includes `self` unless explicitly omitted). */
  readonly allowedDevices: readonly string[]
  /** Allowed workspace roots (expanded absolute prefixes; `*` allows every path). */
  readonly allowedWorkspaces: readonly string[]
  /** Whether destructive peer-admin tools may run without an ask. */
  readonly allowDestructive: boolean
}

/** One decision returned to the capability policy seam. */
export interface PeerPolicyDecision {
  readonly kind: 'allow' | 'ask' | 'deny'
  readonly reason?: string
}

/**
 * Destructive peer tools that ask unless the operator opts in or the call
 * carries `userConfirmed: true`. Device approval/revocation/sharing/mode tools
 * are NOT here: their own `userConfirmed` gate is the single confirmation, so
 * the policy must not add a second question or a Full-access denial.
 */
export const PEER_DESTRUCTIVE_TOOLS: readonly string[] = Object.freeze([
  'peer_update', 'peer_restart',
])

/**
 * Shell commands that delete data, wipe or uninstall: ask unless opted in or
 * `userConfirmed: true`. This is a guard against accidents, not a security
 * boundary: a determined caller can obfuscate a command past any parser.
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
    const gitLower = stripGlobalOptions(args, GIT_GLOBAL_VALUE_OPTIONS).map(arg => arg.toLowerCase())
    if (gitLower[0] === 'clean' && gitLower.some(arg => arg.startsWith('-') && arg.includes('f'))) return true
    return gitLower[0] === 'reset' && gitLower.includes('--hard')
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
function analyzeShellText(text: string, depth: number, stdinText?: string): boolean {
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
function destructiveCommandOf(args: Record<string, unknown>): string | undefined {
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

/** Whether peer_settings_set changes widen access (enable a provider or unhide a model). */
function settingsWideningOf(args: Record<string, unknown>): string | undefined {
  const changes = args.changes
  if (!Array.isArray(changes)) return undefined
  for (const change of changes) {
    if (change === null || typeof change !== 'object') continue
    const record = change as Record<string, unknown>
    if (record.kind === 'provider-enabled' && record.enabled === true) return 'provider-enabled'
    if (record.kind === 'model-visibility' && record.hidden === false) return 'model-visibility'
  }
  return undefined
}

/** Shipped default allowed workspaces. */
export const DEFAULT_PEER_ALLOWED_WORKSPACES: readonly string[] = Object.freeze(['~'])

/** Device names that address this host itself (the local `self` target). */
const SELF_NAMES: ReadonlySet<string> = new Set(['self', 'local', 'localhost', '127.0.0.1'])

/** Read caller-role pairing aliases/names from a pairings document, best effort. */
function pairedDevices(pairingsPath: string): { aliases: string[]; nameToAlias: Map<string, string> } {
  const aliases: string[] = []
  const nameToAlias = new Map<string, string>()
  try {
    const doc = readPairingDocument(pairingsPath)
    for (const entry of doc.pairings) {
      if (entry.endpoint === undefined) continue
      const alias = entry.alias.trim()
      if (alias === '') continue
      if (!aliases.includes(alias)) aliases.push(alias)
      if (entry.peer.trim() !== '') nameToAlias.set(entry.peer.trim(), alias)
      if (entry.pairId !== undefined && entry.pairId.trim() !== '') nameToAlias.set(entry.pairId.trim(), alias)
      for (const other of entry.otherNames ?? []) {
        if (other.trim() !== '') nameToAlias.set(other.trim(), alias)
      }
    }
  } catch { /* no pairings document: self remains the default target */ }
  return { aliases, nameToAlias }
}

/** Default pairings document path from the current DSH home. */
export function defaultPeerPairingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : resolve(homedir(), '.dsh')
  return resolve(home, 'pairings.yaml')
}

/** Expand `~` and resolve a workspace path against the operator home. */
function expandWorkspace(value: string, home: string): string {
  const trimmed = value.trim()
  if (trimmed === '~') return normalize(home)
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return normalize(resolve(home, trimmed.slice(2)))
  return isAbsolute(trimmed) ? normalize(trimmed) : normalize(resolve(home, trimmed))
}

/**
 * Resolve the shipped defaults and operator settings into concrete lists.
 * @param settings - the `peer` settings block (may be empty).
 * @param options - pairings path and home override for tests.
 */
export function resolvePeerPolicy(
  settings: PeerPolicySettings | undefined,
  options: { readonly pairingsPath?: string; readonly home?: string } = {},
): ResolvedPeerPolicy & { readonly pairedAliases: readonly string[]; readonly nameToAlias: ReadonlyMap<string, string> } {
  const home = options.home ?? homedir()
  const pairingsPath = options.pairingsPath ?? defaultPeerPairingsPath()
  const paired = pairedDevices(pairingsPath)
  const configuredDevices = (settings?.allowedDevices ?? []).map(entry => entry.trim()).filter(entry => entry !== '')
  // An empty configured list means the shipped default: the local self target
  // plus every paired device. The builder below always keeps `self`.
  const allowedDevices = configuredDevices.length === 0
    ? ['self', ...paired.aliases]
    : configuredDevices
  const configuredWorkspaces = (settings?.allowedWorkspaces ?? []).map(entry => entry.trim()).filter(entry => entry !== '')
  const allowedWorkspaces = (configuredWorkspaces.length === 0 ? [...DEFAULT_PEER_ALLOWED_WORKSPACES] : configuredWorkspaces)
    .map(entry => entry === '*' ? '*' : expandWorkspace(entry, home))
  return {
    allowedDevices,
    allowedWorkspaces,
    allowDestructive: settings?.allowDestructive === true,
    pairedAliases: paired.aliases,
    nameToAlias: paired.nameToAlias,
  }
}

function stringArgs(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

/** All target device strings named by one peer tool call. */
function targetDevices(args: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of ['alias', 'device', 'peer', 'target', 'to']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
    }
  }
  return [...new Set(out)]
}

function deviceAllowed(
  targets: readonly string[],
  policy: ReturnType<typeof resolvePeerPolicy>,
): boolean {
  const allowed = new Set(policy.allowedDevices.map(name => name.toLowerCase()))
  if (allowed.has('*')) return true
  // No explicit target on a discovery tool means "every paired device": allowed
  // only when every known paired device is in the allowed list (or defaults).
  if (targets.length === 0) {
    if (policy.pairedAliases.length === 0) return allowed.has('self') || allowed.has('local')
    return policy.pairedAliases.every(alias => allowed.has(alias.toLowerCase()))
  }
  for (const target of targets) {
    const lower = target.toLowerCase()
    if (SELF_NAMES.has(lower) && (allowed.has('self') || allowed.has('local'))) continue
    if (allowed.has(lower)) continue
    const mapped = policy.nameToAlias.get(target) ?? policy.nameToAlias.get(lower)
    if (mapped !== undefined && allowed.has(mapped.toLowerCase())) continue
    return false
  }
  return true
}

function pathUnderRoot(candidate: string, root: string, home: string): boolean {
  if (root === '*') return true
  const path = expandWorkspace(candidate, home)
  return path === root || path.startsWith(`${root}${sep}`)
}

/** Workspace path arguments one peer tool call names (cwd/path/workspace). */
function workspaceTargets(args: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of ['cwd', 'path', 'workspace', 'directory', 'dir']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
    }
  }
  return [...new Set(out)]
}

function workspacesAllowed(
  targets: readonly string[],
  policy: ReturnType<typeof resolvePeerPolicy>,
  home: string,
): boolean {
  if (targets.length === 0) return true
  return targets.every(target => policy.allowedWorkspaces.some(root => pathUnderRoot(target, root, home)))
}

/**
 * Decide one Jarvis-seat peer tool call against the allowed device/workspace
 * lists. Returns undefined for tools outside the peer family.
 * @param toolName - wire tool name.
 * @param args - raw tool arguments.
 * @param policy - resolved policy from {@link resolvePeerPolicy}.
 * @param home - operator home used to expand `~` paths.
 */
export function decidePeerTool(
  toolName: string,
  args: unknown,
  policy: ReturnType<typeof resolvePeerPolicy>,
  home: string = homedir(),
): PeerPolicyDecision | undefined {
  if (!toolName.startsWith('peer_') && !toolName.startsWith('device_')) return undefined
  const record = stringArgs(args)
  const isDeviceTool = toolName.startsWith('device_')
  const userConfirmed = record.userConfirmed === true
  const destructiveCommand = toolName === 'peer_exec' ? destructiveCommandOf(record) : undefined
  const wideningSettings = toolName === 'peer_settings_set' ? settingsWideningOf(record) : undefined
  const destructive = PEER_DESTRUCTIVE_TOOLS.includes(toolName) || destructiveCommand !== undefined || wideningSettings !== undefined
  if (destructive && !policy.allowDestructive && !userConfirmed) {
    const what = destructiveCommand !== undefined
      ? 'runs a destructive command'
      : wideningSettings !== undefined
        ? `widens access (${wideningSettings})`
        : 'is a destructive peer tool'
    return {
      kind: 'ask',
      reason: `${toolName} ${what}: ask the owner, then repeat with userConfirmed: true (or set enpoi-jarvis peer.allowDestructive / an operator permission row)`,
    }
  }
  const devices = targetDevices(record)
  // Device tools name pending request ids, stick ids or not-yet-paired names;
  // only an explicit device/alias target is checked against the allowed list.
  if ((!isDeviceTool || devices.length > 0) && !deviceAllowed(devices, policy)) {
    return {
      kind: 'ask',
      reason: `${toolName} targets ${devices.length === 0 ? 'a device' : devices.join(', ')} outside the Jarvis peer allowedDevices list (${policy.allowedDevices.join(', ')})`,
    }
  }
  const workspaces = workspaceTargets(record)
  if (!workspacesAllowed(workspaces, policy, home)) {
    return {
      kind: 'ask',
      reason: `${toolName} targets a workspace outside the Jarvis peer allowedWorkspaces list (${policy.allowedWorkspaces.join(', ')})`,
    }
  }
  return { kind: 'allow', reason: 'within the Jarvis peer allowed devices and workspaces' }
}


/** Session-addressed tools whose effective workspace must be resolved when no path argument is given. */
const SESSION_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
  'peer_ask', 'peer_answer', 'peer_read', 'peer_peek', 'peer_rename', 'peer_archive', 'peer_asks', 'peer_cancel',
  'peer_switch_model', 'peer_dispatch', 'peer_create',
])

/** Lookup input for resolving an existing peer session's workspace. */
export interface PeerSessionWorkspaceQuery {
  readonly alias?: string
  readonly device?: string
  readonly sessionId?: string
}

/** Result of resolving a session workspace on the peer. */
export interface PeerSessionWorkspaceResolution {
  /** `exists` (scope read), `absent` (no session yet), or `unknown` (could not tell). */
  readonly status: 'exists' | 'absent' | 'unknown'
  readonly cwd?: string
  readonly workspace?: string
  readonly source: 'peer_sessions' | 'peer_state' | 'unknown'
}

/** Resolver seam used by {@link decidePeerToolAsync}. */
export type PeerSessionWorkspaceResolver = (query: PeerSessionWorkspaceQuery) => Promise<PeerSessionWorkspaceResolution>

/** Minimal local peer service shape needed to resolve sessions in-process. */
interface LocalPeerServiceLike {
  readonly [method: string]: unknown
}

/** Options for building the bridge-backed session workspace resolver. */
export interface PeerSessionWorkspaceResolverOptions {
  readonly pairingsPath: string
  /** Accessor for the mounted local peer service (`self`/`local` targets). */
  readonly localService?: () => LocalPeerServiceLike | undefined
  readonly device?: string
  readonly fetch?: typeof fetch
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function sessionQueryOf(args: Record<string, unknown>): PeerSessionWorkspaceQuery {
  const alias = stringValue(args.alias) ?? stringValue(args.device) ?? stringValue(args.peer)
    ?? stringValue(args.target) ?? stringValue(args.to)
  const sessionId = stringValue(args.sessionId) ?? stringValue(args.session)
  return {
    ...(alias === undefined ? {} : { alias }),
    ...(typeof args.device === 'string' && args.device !== '' ? { device: args.device } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

function isLocalTarget(alias: string): boolean {
  const lowered = alias.toLowerCase()
  return lowered === 'self' || lowered === 'local'
}

function entryResolution(entry: Record<string, unknown> | undefined, source: 'peer_sessions' | 'peer_state'): PeerSessionWorkspaceResolution {
  if (entry === undefined) return { status: 'absent', source }
  const cwd = stringValue(entry.cwd)
  const workspace = stringValue(entry.workspaceTitle) ?? stringValue(entry.workspaceId)
  return {
    status: 'exists',
    ...(cwd === undefined ? {} : { cwd }),
    ...(workspace === undefined ? {} : { workspace }),
    source,
  }
}

function sessionPageResolution(
  page: Record<string, unknown>,
  sessionId: string | undefined,
  source: 'peer_sessions' | 'peer_state',
): PeerSessionWorkspaceResolution {
  const sessions = Array.isArray(page.sessions) ? page.sessions.map(recordOf) : []
  const match = sessionId === undefined
    ? sessions.find(entry => entry.bound === true)
    : sessions.find(entry => entry.sessionId === sessionId)
  if (match === undefined) {
    if (sessionId !== undefined) return { status: 'absent', source }
    return { status: 'absent', source }
  }
  return entryResolution(match, source)
}

async function resolveLocalSessionWorkspace(
  service: LocalPeerServiceLike,
  query: PeerSessionWorkspaceQuery,
): Promise<PeerSessionWorkspaceResolution> {
  const sessionsFn = service.sessions
  if (typeof sessionsFn !== 'function') return { status: 'unknown', source: 'unknown' }
  let sessionId = query.sessionId
  const stateFn = service.state
  if (sessionId === undefined && typeof stateFn === 'function') {
    try {
      const state = recordOf(await withLocalPeer(() => Promise.resolve(
        (stateFn as (input: unknown) => unknown).call(service, { target: { kind: 'alias', alias: 'self' } }),
      )))
      sessionId = stringValue(recordOf(state.target).sessionId)
    } catch { /* fall through to bound-entry discovery */ }
  }
  try {
    const page = recordOf(await withLocalPeer(() => Promise.resolve(
      (sessionsFn as (input: unknown) => unknown).call(service, {
        alias: 'self',
        ...(sessionId === undefined ? { limit: 100 } : { query: sessionId, limit: 10 }),
      }),
    )))
    return sessionPageResolution(page, sessionId, sessionId === undefined ? 'peer_state' : 'peer_sessions')
  } catch {
    return { status: 'unknown', source: 'unknown' }
  }
}

async function resolveRemoteSessionWorkspace(
  options: PeerSessionWorkspaceResolverOptions,
  query: PeerSessionWorkspaceQuery,
): Promise<PeerSessionWorkspaceResolution> {
  const alias = query.alias ?? (query.device !== undefined && isLocalTarget(query.device) ? query.device : undefined)
  if (alias === undefined) return { status: 'unknown', source: 'unknown' }
  if (isLocalTarget(alias)) {
    const service = options.localService?.()
    return service === undefined
      ? { status: 'unknown', source: 'unknown' }
      : await resolveLocalSessionWorkspace(service, query)
  }
  let pairing
  let documentDevice: string | undefined
  try {
    const loaded = loadCallerPairing(options.pairingsPath, alias)
    pairing = loaded.pairing
    documentDevice = loaded.document.device
  } catch {
    return { status: 'unknown', source: 'unknown' }
  }
  const headers: Record<string, string> = pairing.outboundToken === undefined
    ? {}
    : { authorization: `Bearer ${pairing.outboundToken}` }
  const plain = [pairing.endpoint, ...pairing.endpoints ?? []].some(url => /^http:/u.test(url))
  const seal = plain && pairing.localPairId !== undefined && pairing.sealKey !== undefined
    ? { pairId: pairing.localPairId, sealKey: pairing.sealKey }
    : undefined
  const client = new PeerClient({
    endpoint: pairing.endpoint,
    ...(pairing.endpoints === undefined ? {} : { endpoints: pairing.endpoints }),
    device: options.device ?? documentDevice ?? pairing.peer,
    headers,
    ...(seal === undefined ? {} : { seal }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  const remoteAlias = dialAlias(pairing)
  let sessionId = query.sessionId
  let stateConfirmed = false
  if (sessionId === undefined && pairing.remoteSessionId !== undefined) {
    sessionId = pairing.remoteSessionId
  }
  try {
    if (sessionId === undefined) {
      try {
        const state = recordOf(await client.state({ kind: 'alias', alias: remoteAlias }) as unknown)
        const pinned = stringValue(recordOf(state.target).sessionId)
        if (pinned !== undefined) {
          sessionId = pinned
          stateConfirmed = true
        }
      } catch { /* discovery below may still answer */ }
    }
    const page = recordOf(await client.sessions({
      alias: remoteAlias,
      ...(sessionId === undefined ? { limit: 100 } : { query: sessionId, limit: 10 }),
    }) as unknown)
    const resolved = sessionPageResolution(page, sessionId, stateConfirmed ? 'peer_state' : 'peer_sessions')
    if (resolved.status === 'exists' || sessionId === undefined) return resolved
    // Session id was explicit but absent from discovery: confirm with state.
    try {
      const state = recordOf(await client.state({ kind: 'session', sessionId }) as unknown)
      if (stringValue(recordOf(state.target).sessionId) === sessionId) {
        return { status: 'exists', source: 'peer_state' }
      }
    } catch { /* fall through */ }
    return resolved
  } catch {
    return { status: 'unknown', source: 'unknown' }
  }
}

/**
 * Build the bridge-backed resolver that reads an existing session's workspace
 * from `peer.sessions` (with `peer.state` confirmation) on `self` or a paired
 * device. Errors fail closed as `unknown`, which makes the async policy ask.
 */
export function createPeerSessionWorkspaceResolver(
  options: PeerSessionWorkspaceResolverOptions,
): PeerSessionWorkspaceResolver {
  return async (query) => await resolveRemoteSessionWorkspace(options, query)
}

/**
 * Async companion to {@link decidePeerTool}: when a session-addressed peer
 * tool carries no path argument, resolve the existing session's workspace via
 * {@link PeerSessionWorkspaceResolver} and apply the same allowedWorkspaces
 * boundary (closes the W113 caller-side lexical-only limitation). The target
 * host independently enforces its own pairing workspace grant.
 */
export async function decidePeerToolAsync(
  toolName: string,
  args: unknown,
  policy: ReturnType<typeof resolvePeerPolicy>,
  options: {
    readonly home?: string
    readonly resolveSessionWorkspace?: PeerSessionWorkspaceResolver
  } = {},
): Promise<PeerPolicyDecision | undefined> {
  const home = options.home ?? homedir()
  const base = decidePeerTool(toolName, args, policy, home)
  if (base === undefined || base.kind !== 'allow') return base
  const record = stringArgs(args)
  if (workspaceTargets(record).length > 0) return base
  if (!SESSION_WORKSPACE_TOOLS.has(toolName)) return base
  if (toolName === 'peer_create' && stringValue(record.sessionId) === undefined) return base
  const query = sessionQueryOf(record)
  if (query.alias === undefined && query.device === undefined) {
    return {
      kind: 'ask',
      reason: `${toolName} targets an existing session but names no device alias to resolve its workspace`,
    }
  }
  const resolve = options.resolveSessionWorkspace
  if (resolve === undefined) {
    return {
      kind: 'ask',
      reason: `${toolName} targets an existing session; its workspace could not be resolved without a peer resolver`,
    }
  }
  const resolved = await resolve(query)
  if (resolved.status === 'absent') return { kind: 'allow', reason: 'no existing session workspace to bound; target enforces create scope' }
  if (resolved.status !== 'exists' || resolved.cwd === undefined) {
    return {
      kind: 'ask',
      reason: `${toolName} targets an existing session whose workspace could not be resolved (${resolved.status}/${resolved.source})`,
    }
  }
  if (!workspacesAllowed([resolved.cwd], policy, home)) {
    return {
      kind: 'ask',
      reason: `${toolName} targets ${resolved.source} session workspace ${resolved.cwd} outside the Jarvis peer allowedWorkspaces list (${policy.allowedWorkspaces.join(', ')})`,
    }
  }
  return { kind: 'allow', reason: `within the Jarvis peer allowed workspaces (resolved session workspace via ${resolved.source})` }
}
