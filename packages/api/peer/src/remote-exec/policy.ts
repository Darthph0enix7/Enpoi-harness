/**
 * Path and command policy for native remote execution.
 *
 * The workspace-root allowlist is the primary containment: every filesystem
 * operation resolves a path and proves it is inside one allowed root. The
 * deny list is defence in depth for commands whose *effect* escapes a root
 * (deleting the filesystem root, formatting a disk, rebooting the host). None
 * of this is a sandbox; it is a pairing-scoped policy with an audit trail, so
 * the pairing document and the remote switch remain the real trust boundary.
 *
 * @module @deepseek-ai/dsh-api-peer/remote-exec/policy
 */

import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import type { PeerExecMode, PeerExecPolicy } from './types.ts'

/** Default per-call output ceiling (1 MiB combined). */
export const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576
/** Default per-call wall-clock ceiling. */
export const DEFAULT_MAX_TIMEOUT_MS = 120_000
/** Hard ceiling a pair cannot raise past. */
export const HARD_MAX_TIMEOUT_MS = 10 * 60 * 1000
/** Hard output ceiling a pair cannot raise past. */
export const HARD_MAX_OUTPUT_BYTES = 16 * 1_048_576

/** Defaults a pairing's ownership/exposure contributes when `exec` omits a field. */
export interface ExecPolicyDefaults {
  readonly mode?: PeerExecMode
  readonly forwardAsk?: boolean
}

/** The pairing fields that decide the user-owned default policy. */
export interface ExecPolicyPairing {
  readonly localPairId?: string
  readonly exposure?: string
}

/**
 * Defaults for one pairing: a user-owned pair (it carries `localPairId`) with
 * full-control `debug` exposure runs unprompted and forwards asks to the
 * calling agent. Every other pair keeps the safe `ask` / no-forward default.
 * Explicit `exec` values always win over these.
 * @param pairing - the pairing entry's ownership and exposure fields.
 * @returns the defaults to apply when `exec` omits them.
 */
export function execPolicyDefaultsForPairing(pairing: ExecPolicyPairing): ExecPolicyDefaults {
  return pairing.localPairId !== undefined && pairing.exposure === 'debug'
    ? { mode: 'allow', forwardAsk: true }
    : {}
}

/**
 * The effective mode a pair list view should show: explicit `exec.mode` when
 * present, otherwise the ownership/exposure default.
 * @param policy - the pair's optional `exec` block.
 * @param pairing - the pairing entry's ownership and exposure fields.
 * @returns the effective mode.
 */
export function effectiveExecMode(policy: PeerExecPolicy | undefined, pairing: ExecPolicyPairing): PeerExecMode {
  return policy?.mode ?? execPolicyDefaultsForPairing(pairing).mode ?? 'ask'
}

/** A policy resolved against defaults, with concrete roots and limits. */
export interface ResolvedExecPolicy {
  readonly mode: PeerExecMode
  readonly workspaceRoots: readonly string[]
  readonly denyPaths: readonly string[]
  readonly denyPatterns: readonly string[]
  readonly allowedTools: readonly string[]
  readonly forwardAsk: boolean
  readonly maxOutputBytes: number
  readonly maxTimeoutMs: number
}

/**
 * Resolve a pairing's `exec` block into concrete values. A missing block is
 * `ask` unless the pairing supplies defaults (a user-owned `debug` pair
 * defaults to `allow` with forwarded asks); read/write stays usable only after
 * a human confirms when the mode is `ask`.
 * @param policy - the optional per-pair block.
 * @param home - home directory used when no roots are configured.
 * @param defaults - ownership/exposure defaults for omitted fields.
 * @returns the resolved policy.
 */
export function resolveExecPolicy(
  policy: PeerExecPolicy | undefined,
  home: string = homedir(),
  defaults: ExecPolicyDefaults = {},
): ResolvedExecPolicy {
  const mode = policy?.mode ?? defaults.mode ?? 'ask'
  const roots = (policy?.workspaceRoots ?? [])
    .filter((root): root is string => typeof root === 'string' && root.length > 0)
    .map(root => resolve(root))
  const denyPaths = (policy?.denyPaths ?? [])
    .filter((root): root is string => typeof root === 'string' && root.length > 0)
    .map(root => resolve(root))
  return {
    mode,
    workspaceRoots: roots.length > 0 ? roots : [resolve(home)],
    denyPaths,
    denyPatterns: [...(policy?.denyPatterns ?? [])],
    allowedTools: [...(policy?.allowedTools ?? [])],
    forwardAsk: policy?.forwardAsk ?? defaults.forwardAsk ?? false,
    maxOutputBytes: clampInt(policy?.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1, HARD_MAX_OUTPUT_BYTES),
    maxTimeoutMs: clampInt(policy?.maxTimeoutMs, DEFAULT_MAX_TIMEOUT_MS, 1_000, HARD_MAX_TIMEOUT_MS),
  }
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/**
 * Resolve `candidate` (absolute, or relative to `base`) and prove it is inside
 * one of the workspace roots. Symlink escape is not prevented (a root that
 * itself contains a symlink out is the operator's choice); the lexical
 * containment check keeps `..` traversal from leaving the root.
 * @param candidate - path from the request.
 * @param roots - resolved workspace roots.
 * @param base - base directory for a relative path; defaults to the first root.
 * @returns the resolved absolute path.
 * @throws an Error whose message names the containment failure.
 */
export function resolveWithinRoots(candidate: string, roots: readonly string[], base?: string): string {
  if (typeof candidate !== 'string' || candidate.length === 0) throw new Error('path must be a non-empty string')
  const fallback = roots[0]
  if (fallback === undefined) throw new Error('no workspace root is configured')
  const start = base ?? fallback
  const absolute = isAbsolute(candidate) ? normalize(candidate) : resolve(start, candidate)
  for (const root of roots) {
    const rel = relative(root, absolute)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return absolute
  }
  throw new Error(`path ${JSON.stringify(absolute)} is outside the workspace roots (${roots.join(', ')})`)
}

/**
 * Whether `candidate` is equal to or inside one of the given roots.
 * @param candidate - absolute path to test.
 * @param roots - absolute roots.
 * @returns true when the path is inside any root.
 */
export function isWithinAny(candidate: string, roots: readonly string[], caseInsensitive = false): boolean {
  if (roots.length === 0) return false
  const absolute = resolve(candidate)
  const fold = (value: string): string => caseInsensitive ? value.toLowerCase() : value
  for (const root of roots) {
    const rel = relative(fold(resolve(root)), fold(absolute))
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return true
  }
  return false
}

/** Git global options that consume the next token as their value. */
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source'])

/**
 * Classify destructive git subcommands, skipping global options such as
 * `-C <dir>` so `git -C /x reset --hard` is caught like `git reset --hard`.
 * @param command - the shell command about to run.
 * @returns a short reason when the git invocation is destructive.
 */
function gitDanger(command: string): string | undefined {
  for (const match of command.matchAll(/\bgit\b([^|;&\n]*)/gu)) {
    const tokens = (match[1] ?? '').trim().split(/\s+/u).filter(token => token !== '')
    let index = 0
    while (index < tokens.length) {
      const token = tokens[index] as string
      if (token === '--') { index += 1; break }
      if (!token.startsWith('-')) break
      index += 1
      if (GIT_GLOBAL_VALUE_OPTIONS.has(token) && index < tokens.length) index += 1
    }
    const subcommand = tokens[index]?.toLowerCase()
    const rest = tokens.slice(index + 1).map(token => token.toLowerCase())
    if (subcommand === 'reset' && rest.includes('--hard')) return 'git reset --hard discards uncommitted work'
    if (subcommand === 'clean' && rest.some(token => token === '--force' || (token.startsWith('-') && !token.startsWith('--') && token.includes('f')))) {
      return 'git clean -f deletes untracked files'
    }
    if (subcommand === 'push' && rest.some(token => token === '-f' || token === '--force' || token === '--force-with-lease' || token.startsWith('--force-with-lease='))) {
      return 'git push --force rewrites remote history'
    }
  }
  return undefined
}

/** One built-in dangerous command rule. */
interface DangerRule {
  readonly label: string
  readonly test: (command: string) => boolean
}

/**
 * Built-in always-blocked command families. The harness fork had no reusable
 * bash danger classifier (searched: shell/tool-bash, bash-local, permission-
 * presets expose no command classifier), so this table is the local
 * replacement. It matches catastrophic effects that escape a workspace root.
 */
const BUILTIN_DANGER: readonly DangerRule[] = [
  { label: 'recursive delete of a filesystem root or home', test: command => /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME|\/\*|~\/\*)(\s|$)/u.test(command) },
  { label: 'mkfs filesystem format', test: command => /\bmkfs(\.[a-z0-9]+)?\b|\bmke2fs\b|\bwipefs\b/u.test(command) },
  { label: 'raw write to a block device', test: command => /\bdd\b[^|;]*\bof=\/dev\//u.test(command) },
  { label: 'redirect to a block device', test: command => />\s*\/dev\/(sd|nvme|hd|vd|xvd)[a-z]?\b/u.test(command) },
  { label: 'power state change', test: command => /\b(shutdown|reboot|poweroff|halt)\b/u.test(command) },
  { label: 'fork bomb', test: command => /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/u.test(command) },
  { label: 'recursive permission change on a system root', test: command => /\bch(mod|own)\s+-[a-zA-Z]*R[a-zA-Z]*\s+[^ ]+\s+(\/|~|\/\*|~\/\*)(\s|$)/u.test(command) },
  { label: 'pipe a download straight into a shell', test: command => /\b(curl|wget)\b[^|;]*\|\s*(sudo\s+)?(ba|z)?sh\b/u.test(command) },
  { label: 'overwrite the master boot record', test: command => /\bdd\b[^|;]*\bof=\/dev\/(sd|nvme|hd|vd|xvd)/u.test(command) },
  // Windows/PowerShell/cmd catastrophic effects (case-insensitive: both
  // PowerShell and cmd resolve command names that way).
  { label: 'Windows recursive directory delete', test: command => /\b(?:rd|rmdir)\b[^|;]*\/s\b/i.test(command) },
  { label: 'Windows force delete', test: command => /\b(?:del|erase)\b[^|;]*\/[fsq]\b/i.test(command) },
  { label: 'PowerShell recursive delete', test: command => /\bremove-item\b[^|;]*\s-(?:recurse|r)\b/i.test(command) },
  { label: 'PowerShell content wipe', test: command => /\b(?:clear-content|clear-item|remove-itemproperty)\b/i.test(command) },
  { label: 'disk format', test: command => /\bformat(?:\.com)?\s+[a-z]:(?:\\|\/|\s|$)|\bformat-volume\b/i.test(command) },
  { label: 'disk partition editor', test: command => /(?:^|[;&|(]\s*)\bdiskpart(?:\.exe)?\b/i.test(command) },
  { label: 'power state change', test: command => /\b(?:stop-computer|restart-computer)\b/i.test(command) },
  { label: 'execution policy change', test: command => /\bset-executionpolicy\b/i.test(command) },
  { label: 'registry/service system mutation', test: command => /\breg(?:\.exe)?\s+delete\b|\bsc(?:\.exe)?\s+delete\b|\bschtasks(?:\.exe)?\b[^|;]*\/delete\b/i.test(command) },
  { label: 'boot configuration change', test: command => /\bbcdedit(?:\.exe)?\b/i.test(command) },
  { label: 'ownership/permission override', test: command => /\b(?:takeown|icacls)(?:\.exe)?\b/i.test(command) },
  { label: 'PowerShell dynamic execution', test: command => /\b(?:invoke-expression|iex)\b|\b(?:pwsh|powershell)(?:\.exe)?\b[^|;]*\s-(?:enc|encodedcommand|ec|e)\b/i.test(command) },
  { label: 'pipe into a Windows shell', test: command => /\|\s*(?:pwsh|powershell)(?:\.exe)?(?:\s|$)|\|\s*(?:cmd(?:\.exe)?\s+[\/-][ck])\b/i.test(command) },
  { label: 'destructive git operation', test: command => gitDanger(command) !== undefined },
]

/**
 * Classify a command against the built-in table plus the pair's deny list.
 * Custom patterns are substring matches unless written as `/pattern/flags`.
 * @param command - the shell command about to run.
 * @param customPatterns - per-pair patterns.
 * @returns the blocking label and matched pattern, or `undefined` when clear.
 */
export function classifyDangerousCommand(
  command: string,
  customPatterns: readonly string[] = [],
): { readonly reason: string; readonly pattern: string } | undefined {
  for (const rule of BUILTIN_DANGER) {
    if (rule.test(command)) return { reason: rule.label, pattern: '<builtin>' }
  }
  for (const pattern of customPatterns) {
    if (typeof pattern !== 'string' || pattern.length === 0) continue
    const match = parseRegexPattern(pattern)
    if (match !== undefined) {
      if (match.test(command)) return { reason: 'pair deny list', pattern }
    } else if (command.includes(pattern)) {
      return { reason: 'pair deny list', pattern }
    }
  }
  return undefined
}

/** Parse `/pattern/flags` into a RegExp, or undefined for a plain literal. */
function parseRegexPattern(pattern: string): RegExp | undefined {
  if (!pattern.startsWith('/') || pattern.length < 3) return undefined
  const lastSlash = pattern.lastIndexOf('/')
  if (lastSlash <= 0) return undefined
  const body = pattern.slice(1, lastSlash)
  const flags = pattern.slice(lastSlash + 1)
  if (!/^[gimsuy]*$/u.test(flags)) return undefined
  try {
    return new RegExp(body, flags)
  } catch {
    return undefined
  }
}

/**
 * Extract the argv[0] tool name of a shell command for the optional allowlist.
 * Handles leading `env`, `sudo`, and simple quoting; a compound command
 * (`a && b`) is not decomposed, so an allowlist is only as strong as the
 * command it names. Callers that need strict composition should not set it.
 * @param command - the shell command.
 * @returns the first word, or undefined when it cannot be read.
 */
export function commandToolName(command: string, depth = 0): string | undefined {
  if (depth > 3) return undefined
  const tokens = command.trim().split(/\s+/u)
  let index = 0
  // Skip leading `VAR=value` assignments.
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=\S*$/u.test(tokens[index] as string)) index += 1
  // Skip `env`/`sudo` wrappers (and the flags sudo consumes an argument for).
  const sudoArgFlags = new Set(['-u', '--user', '-g', '--group', '-p', '--prompt', '-C', '--close-from', '-h', '--host', '-r', '--role', '-t', '--type', '-U', '--other-user', '-R', '--chroot'])
  for (let guard = 0; guard < 8 && index < tokens.length; guard += 1) {
    const token = tokens[index] as string
    if (token === 'env') { index += 1; while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index] as string)) index += 1; continue }
    if (token === 'sudo') {
      index += 1
      while (index < tokens.length) {
        const flag = tokens[index] as string
        if (!flag.startsWith('-')) break
        index += 1
        if (sudoArgFlags.has(flag) && index < tokens.length) index += 1
      }
      continue
    }
    break
  }
  const raw = tokens[index]
  if (raw === undefined) return undefined
  const unquoted = raw.replace(/^["']+|["']+$/gu, '')
  const base = unquoted.split(/[\\/]/u).pop()
  if (base === undefined || base === '') return undefined
  // Parse a Windows shell wrapper: `cmd /c <inner>`, `pwsh -Command <inner>`,
  // `powershell -c <inner>`. EncodedCommand payloads are opaque (undefined).
  const lower = base.toLowerCase()
  if (lower === 'cmd' || lower === 'cmd.exe') {
    let cursor = index + 1
    while (cursor < tokens.length && tokens[cursor]?.startsWith('/') === true) {
      const flag = (tokens[cursor] as string).toLowerCase()
      cursor += 1
      if (flag === '/c' || flag === '/k') break
    }
    if (cursor >= tokens.length) return base
    return commandToolName(tokens.slice(cursor).join(' '), depth + 1) ?? base
  }
  if (lower === 'pwsh' || lower === 'pwsh.exe' || lower === 'powershell' || lower === 'powershell.exe') {
    let flagIndex = -1
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const flag = (tokens[cursor] as string).toLowerCase()
      if (flag === '-command' || flag === '-c') { flagIndex = cursor; break }
      if (flag === '-encodedcommand' || flag === '-enc' || flag === '-ec' || flag === '-e') return undefined
    }
    if (flagIndex === -1 || flagIndex + 1 >= tokens.length) return base
    return commandToolName(tokens.slice(flagIndex + 1).join(' '), depth + 1) ?? base
  }
  return base
}

/** Whether an argv[0] is allowed by the (optional) tool allowlist. */
export function toolAllowed(tool: string | undefined, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true
  if (tool === undefined) return false
  return allowlist.includes(tool)
}

/** Normalize a Windows/POSIX path for display; exported for tests. */
export function displayPath(path: string): string {
  return normalize(path).split(sep).join('/')
}

/**
 * Resolve a real path inside one of the workspace roots, following symlinks.
 *
 * The lexical {@link resolveWithinRoots} check alone lets a symlink that lives
 * inside a root point outside it. This resolves the candidate (or its nearest
 * existing ancestor, for a not-yet-created write target) with `fs.realpath` and
 * requires the real target to sit inside a real root. Roots themselves are
 * resolved too, so a root that is a symlink still compares in real space.
 *
 * @param candidate - path from the request.
 * @param roots - configured workspace roots.
 * @param base - base directory for a relative path; defaults to the first root.
 * @returns the real absolute path to operate on.
 * @throws an Error whose message names the containment failure.
 */
export async function realpathWithinRoots(candidate: string, roots: readonly string[], base?: string): Promise<string> {
  const bootstrap = await import('node:fs/promises')
  if (typeof candidate !== 'string' || candidate.length === 0) throw new Error('path must be a non-empty string')
  const fallback = roots[0]
  if (fallback === undefined) throw new Error('no workspace root is configured')
  const start = base ?? fallback
  const lexical = isAbsolute(candidate) ? normalize(candidate) : resolve(start, candidate)
  const realRoots: string[] = []
  for (const root of roots) {
    try { realRoots.push(await bootstrap.realpath(root)) } catch { realRoots.push(resolve(root)) }
  }
  const real = await realpathOfNearest(lexical, bootstrap.realpath)
  for (const root of realRoots) {
    const rel = relative(root, real)
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return real
  }
  throw new Error(`path ${JSON.stringify(real)} is outside the workspace roots (${realRoots.join(', ')})`)
}

/**
 * Realpath a path that may not exist yet: walk up to the nearest existing
 * ancestor, realpath it, then re-append the missing tail. This is what makes a
 * create still safe when the file does not exist.
 */
export async function realpathOfNearest(
  path: string,
  realpath: (path: string) => Promise<string>,
): Promise<string> {
  const missing: string[] = []
  let current = path
  for (let guard = 0; guard < 256; guard += 1) {
    try {
      const real = await realpath(current)
      return missing.length === 0 ? real : resolve(real, ...missing.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return path
      missing.push(basename(current))
      current = parent
    }
  }
  return path
}
