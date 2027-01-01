/**
 * Fixed read-only tool set for side chat: read/list/search files confined to
 * the session workspace (symlink-safe and sensitive-path-safe), search and
 * read the session log (including full single events), and list sub-agents
 * with their latest output. No shell, no writes, no messages, no MCP, no
 * approvals. Every tool is async, yields to the event loop, honors the abort
 * signal, and bounds its output, bytes, entries, and elapsed time.
 *
 * @module @deepseek-ai/dsh-api-side-chat/tools
 */

import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { redactSecrets } from '@deepseek-ai/dsh-context-recall/src/redact.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubagentCatalogEntry, SubagentDescendantListEntry, SubagentListEntry } from '@deepseek-ai/dsh-subagent'
import { contentText, eventText, readSessionEvents } from './session-read.ts'

/** One read-only tool exposed to the side-chat model. */
export interface SideChatTool {
  /** Tool name. */
  readonly name: string
  /** Model-facing description. */
  readonly description: string
  /** JSON Schema object for the arguments. */
  readonly parameters: Record<string, unknown>
  /** Execute the tool and return text for the model. */
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<string>
}

/** Context shared by the side-chat tools. */
export interface SideChatToolContext {
  /** Host context for optional services. */
  readonly ctx: Context
  /** Session the side chat is about. */
  readonly sessionId: string
  /** Session workspace root, when recorded. */
  readonly workspace?: string
  /** Session events in log order. */
  readonly events: readonly SessionEvent[]
  /** Extra sensitive path patterns; defaults to {@link DEFAULT_SENSITIVE_PATTERNS}. */
  readonly sensitivePaths?: readonly string[]
  /** Sensitive folder patterns checked against the absolute path too; defaults to {@link DEFAULT_SENSITIVE_FOLDER_PATTERNS}. */
  readonly sensitiveFolderPaths?: readonly string[]
}

/** A tool-level refusal or failure surfaced to the model as an error result. */
export class SideChatToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SideChatToolError'
  }
}

const MAX_TOOL_OUTPUT_CHARS = 16_000
const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_LIST_ENTRIES = 500
const MAX_LIST_EXAMINED = 5000
const MAX_SEARCH_FILES = 5000
const MAX_SEARCH_ENTRIES = 20_000
const MAX_SEARCH_BYTES = 64 * 1024 * 1024
const MAX_SEARCH_MS = 2000
const MAX_SEARCH_DEPTH = 12
const MAX_SUBAGENTS = 20
const YIELD_EVERY = 25
const LOG_YIELD_EVERY = 200
const SKIP_DIRS = new Set(['node_modules', '.git'])

/** Safe default sensitive folder patterns checked against the absolute path as well as the workspace-relative path. */
export const DEFAULT_SENSITIVE_FOLDER_PATTERNS: readonly string[] = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.config/gcloud',
  '.config/gh',
  '.local/share/keyrings',
  '.dsh',
]

/** Safe default sensitive path patterns (basename globs, relative globs, or absolute prefixes). */
export const DEFAULT_SENSITIVE_PATTERNS: readonly string[] = [
  '.env',
  '.env.*',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.config/gcloud',
  '.config/gh',
  '.local/share/keyrings',
  'id_rsa',
  'id_rsa.*',
  'id_ed25519',
  'id_ed25519.*',
  'id_ecdsa',
  'id_ecdsa.*',
  'id_dsa',
  'id_dsa.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.kdbx',
  '*.age',
  '*.gpg',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'token.json',
  'auth.json',
  'cookies',
  'cookies.sqlite',
  '.dsh',
]

/** Yield one macrotask so timers, aborts, and other chats can run. */
async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve) })
}

/** Throw a tool error when the caller aborted. */
function throwIfAborted(signal: AbortSignal, what: string): void {
  if (signal.aborted) throw new SideChatToolError(`${what} stopped.`)
}

/** Escape one glob pattern into a regular expression source. */
function globSource(pattern: string): string {
  return pattern
    .split('')
    .map((char) => {
      if (char === '*') return '[^/]*'
      if (char === '?') return '[^/]'
      return /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char
    })
    .join('')
}

interface CompiledSensitivePattern {
  readonly absolute?: string
  readonly regex: RegExp
  readonly hasSlash: boolean
}

/** Compile the configured sensitive patterns once per tool build. */
function compileSensitivePatterns(patterns: readonly string[]): CompiledSensitivePattern[] {
  const compiled: CompiledSensitivePattern[] = []
  for (const raw of patterns) {
    const pattern = raw.trim()
    if (pattern === '') continue
    if (isAbsolute(pattern)) {
      compiled.push({ absolute: pattern, regex: /$^/u, hasSlash: true })
      continue
    }
    const normalized = pattern.split(sep).join('/')
    const hasSlash = normalized.includes('/')
    const source = globSource(normalized)
    compiled.push({
      regex: new RegExp(hasSlash ? `(?:^|/)${source}(?:/|$)` : `^${source}$`, 'iu'),
      hasSlash,
    })
  }
  return compiled
}

/** Whether one resolved path is sensitive (checked after symlink resolution). */
function isSensitivePath(
  root: string,
  real: string,
  patterns: readonly CompiledSensitivePattern[],
  folderPatterns: readonly CompiledSensitivePattern[],
  dshHome: string,
): boolean {
  if (real === dshHome || real.startsWith(dshHome + sep)) return true
  const rel = relative(root, real).split(sep).join('/')
  const segments = rel === '' ? [] : rel.split('/')
  const absolute = real.split(sep).join('/')
  const absoluteSegments = absolute.split('/')
  const matches = (pattern: CompiledSensitivePattern, path: string, pathSegments: readonly string[]): boolean => {
    if (pattern.absolute !== undefined) {
      return real === pattern.absolute || real.startsWith(pattern.absolute + sep)
    }
    if (pattern.hasSlash) return pattern.regex.test(path)
    return pathSegments.some(segment => pattern.regex.test(segment))
  }
  for (const pattern of patterns) {
    if (matches(pattern, rel, segments)) return true
  }
  for (const pattern of folderPatterns) {
    if (matches(pattern, rel, segments)) return true
    if (matches(pattern, absolute, absoluteSegments)) return true
  }
  return false
}

/** Resolve the real workspace root, refusing a missing workspace. */
async function workspaceRoot(workspace: string | undefined): Promise<string> {
  if (workspace === undefined || workspace.trim() === '') {
    throw new SideChatToolError('This session has no workspace.')
  }
  try {
    return await realpath(workspace)
  } catch {
    throw new SideChatToolError(`Workspace does not exist: ${workspace}`)
  }
}

/** Resolve a requested path inside the workspace, following symlinks and refusing escapes. */
async function resolveInside(root: string, requested: string): Promise<string> {
  const candidate = isAbsolute(requested) ? requested : join(root, requested)
  let real: string
  try {
    real = await realpath(candidate)
  } catch {
    throw new SideChatToolError(`Path not found: ${requested}`)
  }
  if (real !== root && !real.startsWith(root + sep)) {
    throw new SideChatToolError(`Path is outside the session workspace: ${requested}`)
  }
  return real
}

/** Whether a real path stays inside the workspace root. */
function isInside(root: string, real: string): boolean {
  return real === root || real.startsWith(root + sep)
}

/** Read a required string argument. */
function stringArg(args: Record<string, unknown>, name: string, required: true): string
function stringArg(args: Record<string, unknown>, name: string, required: false): string | undefined
function stringArg(args: Record<string, unknown>, name: string, required: boolean): string | undefined {
  const value = args[name]
  if (typeof value === 'string') return value
  if (required) throw new SideChatToolError(`Missing string argument: ${name}`)
  return undefined
}

/** Read an optional integer argument. */
function intArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const value = args[name]
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

/** Clip text to a code-unit budget. */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  let end = Math.max(0, limit - 1)
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${text.slice(0, Math.max(0, end))}…`
}

/** Shared sensitive-path state for one tool build. */
interface SensitiveState {
  readonly patterns: readonly CompiledSensitivePattern[]
  readonly folderPatterns: readonly CompiledSensitivePattern[]
  readonly dshHome: string
}

function sensitiveState(toolCtx: SideChatToolContext): SensitiveState {
  const patterns = toolCtx.sensitivePaths ?? DEFAULT_SENSITIVE_PATTERNS
  const folderPatterns = toolCtx.sensitiveFolderPaths ?? DEFAULT_SENSITIVE_FOLDER_PATTERNS
  return {
    patterns: compileSensitivePatterns(patterns),
    folderPatterns: compileSensitivePatterns(folderPatterns),
    dshHome: resolveDshHome(),
  }
}

/** Refuse a sensitive resolved path. */
function assertNotSensitive(root: string, real: string, state: SensitiveState, requested: string): void {
  if (isSensitivePath(root, real, state.patterns, state.folderPatterns, state.dshHome)) {
    throw new SideChatToolError(`Refusing to access sensitive path: ${requested}`)
  }
}

/** Read a file inside the workspace. */
function readFileTool(toolCtx: SideChatToolContext, sensitive: SensitiveState): SideChatTool {
  return {
    name: 'read_file',
    description: 'Read a text file inside the session workspace. Paths outside the workspace and sensitive paths are refused.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, relative to the workspace or absolute inside it.' },
        offset: { type: 'integer', description: '1-based first line to return.' },
        limit: { type: 'integer', description: 'Maximum number of lines to return (default 200).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args, signal) {
      throwIfAborted(signal, 'Read')
      const root = await workspaceRoot(toolCtx.workspace)
      const requested = stringArg(args, 'path', true)
      const real = await resolveInside(root, requested)
      assertNotSensitive(root, real, sensitive, requested)
      const info = await stat(real)
      if (!info.isFile()) throw new SideChatToolError(`Not a file: ${requested}`)
      if (info.size > MAX_READ_BYTES) throw new SideChatToolError(`File is too large to read: ${requested}`)
      const text = redactSecrets(await readFile(real, 'utf8'))
      throwIfAborted(signal, 'Read')
      const lines = text.split('\n')
      const total = lines.length
      const offset = intArg(args, 'offset', 1, 1, Math.max(1, total))
      const limit = intArg(args, 'limit', 200, 1, 2000)
      const selected: string[] = []
      for (let index = offset - 1; index < total && selected.length < limit; index += 1) {
        const line = lines[index] ?? ''
        const candidate = [...selected, line]
        const returned = candidate.length
        const header = `File: ${relative(root, real) || '.'} (lines ${String(offset)}-${String(offset + returned - 1)} of ${String(total)})`
        const next = offset + returned
        const continuation = next <= total ? `\n[more lines available: call read_file with offset=${String(next)}]` : ''
        const output = `${header}\n${candidate.join('\n')}${continuation}`
        if (output.length > MAX_TOOL_OUTPUT_CHARS && selected.length > 0) break
        if (output.length > MAX_TOOL_OUTPUT_CHARS) {
          const available = Math.max(0, MAX_TOOL_OUTPUT_CHARS - header.length - 1 - continuation.length)
          selected.push(clip(line, available))
          break
        }
        selected.push(line)
      }
      const returned = selected.length
      const header = `File: ${relative(root, real) || '.'} (lines ${String(offset)}-${String(offset + Math.max(0, returned - 1))} of ${String(total)})`
      const next = offset + returned
      const continuation = next <= total ? `\n[more lines available: call read_file with offset=${String(next)}]` : ''
      return `${header}\n${selected.join('\n')}${continuation}`
    },
  }
}

/** List a directory inside the workspace. */
function listFilesTool(toolCtx: SideChatToolContext, sensitive: SensitiveState): SideChatTool {
  return {
    name: 'list_files',
    description: 'List files and directories inside the session workspace. Paths outside the workspace and sensitive paths are refused or skipped.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path, relative to the workspace or absolute inside it. Defaults to the workspace root.' },
      },
      additionalProperties: false,
    },
    async execute(args, signal) {
      throwIfAborted(signal, 'Listing')
      const root = await workspaceRoot(toolCtx.workspace)
      const requested = stringArg(args, 'path', false) ?? '.'
      const real = await resolveInside(root, requested)
      assertNotSensitive(root, real, sensitive, requested)
      const info = await stat(real)
      if (!info.isDirectory()) throw new SideChatToolError(`Not a directory: ${requested}`)
      const entries = await readdir(real, { withFileTypes: true })
      const lines: string[] = []
      let examined = 0
      let omitted = 0
      for (const entry of entries) {
        if (examined >= MAX_LIST_EXAMINED) {
          omitted += entries.length - examined
          break
        }
        examined += 1
        if (examined % YIELD_EVERY === 0) {
          await yieldToEventLoop()
          throwIfAborted(signal, 'Listing')
        }
        const full = join(real, entry.name)
        let target: string
        try {
          target = await realpath(full)
        } catch {
          continue
        }
        if (!isInside(root, target)) continue
        if (isSensitivePath(root, target, sensitive.patterns, sensitive.folderPatterns, sensitive.dshHome)) continue
        let isDir = entry.isDirectory()
        try {
          isDir = (await stat(target)).isDirectory()
        } catch {
          continue
        }
        if (lines.length >= MAX_LIST_ENTRIES) {
          omitted += 1
          continue
        }
        lines.push(isDir ? `${entry.name}/` : entry.name)
      }
      lines.sort()
      const header = `Directory: ${relative(root, real) || '.'} (${String(lines.length)} entries${omitted > 0 ? `, ${String(omitted)} omitted` : ''})`
      return clip(redactSecrets(`${header}\n${lines.join('\n')}`), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Search text files inside the workspace. */
function searchFilesTool(toolCtx: SideChatToolContext, sensitive: SensitiveState): SideChatTool {
  return {
    name: 'search_files',
    description: 'Search text files inside the session workspace for a literal string. Paths outside the workspace and sensitive paths are refused or skipped. Bounded by files, bytes, entries, and time; the result says when it was cut short.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text to search for (case-insensitive).' },
        path: { type: 'string', description: 'Directory to search, relative to the workspace or absolute inside it. Defaults to the workspace root.' },
        maxResults: { type: 'integer', description: 'Maximum matching lines to return (default 50).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(args, signal) {
      throwIfAborted(signal, 'Search')
      const root = await workspaceRoot(toolCtx.workspace)
      const query = stringArg(args, 'query', true)
      if (query === '') throw new SideChatToolError('Search query must not be empty.')
      const requested = stringArg(args, 'path', false) ?? '.'
      const start = await resolveInside(root, requested)
      assertNotSensitive(root, start, sensitive, requested)
      const maxResults = intArg(args, 'maxResults', 50, 1, 200)
      const needle = query.toLowerCase()
      const results: string[] = []
      const visitedDirs = new Set<string>()
      const deadline = Date.now() + MAX_SEARCH_MS
      let filesRead = 0
      let bytesRead = 0
      let entriesExamined = 0
      let cutShort: string | undefined
      const checkLimits = (): boolean => {
        throwIfAborted(signal, 'Search')
        if (results.length >= maxResults) {
          cutShort ??= 'result limit'
          return true
        }
        if (filesRead >= MAX_SEARCH_FILES) {
          cutShort ??= 'file limit'
          return true
        }
        if (bytesRead >= MAX_SEARCH_BYTES) {
          cutShort ??= 'byte limit'
          return true
        }
        if (entriesExamined >= MAX_SEARCH_ENTRIES) {
          cutShort ??= 'entry limit'
          return true
        }
        if (Date.now() > deadline) {
          cutShort ??= 'time limit'
          return true
        }
        return false
      }
      const searchFile = async (real: string): Promise<void> => {
        if (checkLimits()) return
        let info
        try {
          info = await lstat(real)
        } catch {
          return
        }
        if (!info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) return
        filesRead += 1
        bytesRead += info.size
        let text: string
        try {
          text = redactSecrets(await readFile(real, 'utf8'))
        } catch {
          return
        }
        if (text.includes('\0')) return
        const lines = text.split('\n')
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? ''
          if (line.toLowerCase().includes(needle)) {
            results.push(`${relative(root, real)}:${String(index + 1)}: ${clip(line.trim(), 240)}`)
            if (results.length >= maxResults) {
              cutShort ??= 'result limit'
              return
            }
          }
        }
      }
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (checkLimits()) return
        if (depth > MAX_SEARCH_DEPTH) {
          cutShort ??= 'depth limit'
          return
        }
        if (visitedDirs.has(dir)) return
        visitedDirs.add(dir)
        let entries
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (checkLimits()) return
          entriesExamined += 1
          if (entriesExamined % YIELD_EVERY === 0) await yieldToEventLoop()
          if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
          const full = join(dir, entry.name)
          let real: string
          try {
            real = await realpath(full)
          } catch {
            continue
          }
          if (!isInside(root, real)) continue
          if (isSensitivePath(root, real, sensitive.patterns, sensitive.folderPatterns, sensitive.dshHome)) continue
          let info
          try {
            info = await lstat(real)
          } catch {
            continue
          }
          if (info.isDirectory()) {
            await walk(real, depth + 1)
            continue
          }
          if (!info.isFile()) continue
          await searchFile(real)
          if (filesRead % YIELD_EVERY === 0) await yieldToEventLoop()
        }
      }
      const startInfo = await stat(start)
      if (startInfo.isDirectory()) await walk(start, 0)
      else await searchFile(start)
      const body = results.length === 0 ? 'No matches.' : results.join('\n')
      const note = cutShort === undefined ? '' : `\n[search cut short: ${cutShort}]`
      return clip(redactSecrets(`${body}${note}`), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Valid seq range text for the session log. */
function seqRange(events: readonly SessionEvent[]): string {
  const first = events[0]?.seq
  const last = events.at(-1)?.seq
  if (first === undefined || last === undefined) return 'Session log is empty (no valid seq).'
  return `Session log seq range: ${String(first)}..${String(last)} (${String(events.length)} events).`
}

/** Search the session log, newest matches first. */
function searchSessionLogTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'search_session_log',
    description: 'Search the session log for a literal string. Returns the newest matching events first, says how many more matches exist, and reports the valid seq range.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text to search for (case-insensitive).' },
        maxResults: { type: 'integer', description: 'Maximum matching events to return (default 20).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(args, signal) {
      throwIfAborted(signal, 'Log search')
      const query = stringArg(args, 'query', true)
      if (query === '') throw new SideChatToolError('Search query must not be empty.')
      const maxResults = intArg(args, 'maxResults', 20, 1, 100)
      const needle = query.toLowerCase()
      const results: string[] = []
      let matches = 0
      const events = toolCtx.events
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if ((events.length - index) % LOG_YIELD_EVERY === 0) {
          await yieldToEventLoop()
          throwIfAborted(signal, 'Log search')
        }
        const event = events[index]
        if (event === undefined) continue
        const text = redactSecrets(eventText(event))
        if (text === '' || !text.toLowerCase().includes(needle)) continue
        matches += 1
        if (results.length < maxResults) {
          results.push(`[${String(event.seq)}] ${event.type}: ${clip(text.replace(/\s+/g, ' ').trim(), 300)}`)
        }
      }
      const range = seqRange(events)
      if (matches === 0) return `${range}\nNo matching events.`
      const more = matches - results.length
      const lines = [range, ...results]
      if (more > 0) lines.push(`(${String(more)} more matches)`)
      return clip(redactSecrets(lines.join('\n')), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Read a range of the session log. */
function readSessionLogTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'read_session_log',
    description: 'Read a range of session log events by seq with type and a short preview. Use read_session_event for one event in full.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'integer', description: 'First event seq to include.' },
        to: { type: 'integer', description: 'Last event seq to include (default from + 49).' },
      },
      required: ['from'],
      additionalProperties: false,
    },
    async execute(args, signal) {
      throwIfAborted(signal, 'Log read')
      const from = intArg(args, 'from', 0, 0, Number.MAX_SAFE_INTEGER)
      const to = intArg(args, 'to', from + 49, from, Number.MAX_SAFE_INTEGER)
      const range = seqRange(toolCtx.events)
      const entries: Array<{ readonly seq: number; readonly line: string }> = []
      let scanned = 0
      for (const event of toolCtx.events) {
        scanned += 1
        if (scanned % LOG_YIELD_EVERY === 0) {
          await yieldToEventLoop()
          throwIfAborted(signal, 'Log read')
        }
        if (event.seq < from) continue
        if (event.seq > to) break
        const text = redactSecrets(eventText(event))
        const preview = text === '' ? '' : `: ${clip(text.replace(/\s+/g, ' ').trim(), 300)}`
        entries.push({ seq: event.seq, line: `[${String(event.seq)}] ${event.type}${preview}` })
      }
      if (entries.length === 0) return `${range}\nNo events in that range.`
      const maxSeq = toolCtx.events.at(-1)?.seq ?? -1
      const makeHeader = (selected: readonly { readonly seq: number }[]): string => {
        if (selected.length === 0) return range
        return `${range}\nShowing seq ${String(selected[0]?.seq)}..${String(selected.at(-1)?.seq)}`
      }
      const makeContinuation = (selected: readonly { readonly seq: number }[]): string => {
        const last = selected.at(-1)?.seq
        if (last === undefined || last >= maxSeq) return ''
        return `\n[more events available: call read_session_log with from=${String(last + 1)}]`
      }
      const selected: Array<{ readonly seq: number; readonly line: string }> = []
      for (const entry of entries) {
        const candidate = [...selected, entry]
        const output = `${makeHeader(candidate)}\n${candidate.map(item => item.line).join('\n')}${makeContinuation(candidate)}`
        if (output.length > MAX_TOOL_OUTPUT_CHARS && selected.length > 0) break
        if (output.length > MAX_TOOL_OUTPUT_CHARS) {
          const header = makeHeader(candidate)
          const continuation = makeContinuation(candidate)
          const available = Math.max(0, MAX_TOOL_OUTPUT_CHARS - header.length - 1 - continuation.length)
          selected.push({ seq: entry.seq, line: clip(entry.line, available) })
          break
        }
        selected.push(entry)
      }
      return `${makeHeader(selected)}\n${selected.map(item => item.line).join('\n')}${makeContinuation(selected)}`
    },
  }
}

/** Read one session log event in full, with character offset and limit. */
function readSessionEventTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'read_session_event',
    description: 'Read one session log event in full by seq, with a character offset and limit. Reports the valid seq range when the seq is missing.',
    parameters: {
      type: 'object',
      properties: {
        seq: { type: 'integer', description: 'Event seq to read.' },
        offset: { type: 'integer', description: '0-based character offset into the event text (default 0).' },
        limit: { type: 'integer', description: 'Maximum characters to return (default 4000, max 16000).' },
      },
      required: ['seq'],
      additionalProperties: false,
    },
    async execute(args, signal) {
      throwIfAborted(signal, 'Event read')
      await yieldToEventLoop()
      const seq = intArg(args, 'seq', 0, 0, Number.MAX_SAFE_INTEGER)
      const offset = intArg(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER)
      const limit = intArg(args, 'limit', 4000, 1, 16_000)
      const events = toolCtx.events
      let low = 0
      let high = events.length - 1
      let found: SessionEvent | undefined
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const event = events[mid]
        if (event === undefined) break
        if (event.seq === seq) {
          found = event
          break
        }
        if (event.seq < seq) low = mid + 1
        else high = mid - 1
      }
      if (found === undefined) {
        throw new SideChatToolError(`No event with seq ${String(seq)}. ${seqRange(events)}`)
      }
      const text = redactSecrets(eventText(found))
      const start = Math.min(offset, text.length)
      const end = Math.min(text.length, start + limit)
      const header = `Event seq ${String(found.seq)} (${found.type}), chars ${String(start)}-${String(end)} of ${String(text.length)}`
      return clip(`${header}\n${text.slice(start, end)}`, MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Sort sub-agent entries: running first, then newest catalog seq. */
function compareSubagents(
  left: SubagentCatalogEntry | SubagentListEntry | SubagentDescendantListEntry,
  right: SubagentCatalogEntry | SubagentListEntry | SubagentDescendantListEntry,
): number {
  const leftRunning = 'activity' in left && left.activity === 'running' ? 1 : 0
  const rightRunning = 'activity' in right && right.activity === 'running' ? 1 : 0
  if (leftRunning !== rightRunning) return rightRunning - leftRunning
  const leftSeq = 'seq' in left ? left.seq : -1
  const rightSeq = 'seq' in right ? right.seq : -1
  return rightSeq - leftSeq
}

/** List sub-agents with their latest output and running state. */
function listSubagentsTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'list_subagents',
    description: 'List sub-agents of this session, running ones first and newest first, with running state, last activity, and latest assistant output. Says how many were omitted.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute(_args, signal) {
      throwIfAborted(signal, 'Sub-agent listing')
      const subagents = toolCtx.ctx.get('subagents')
      if (subagents === undefined) return 'No sub-agents available.'
      let entries: readonly (SubagentCatalogEntry | SubagentListEntry | SubagentDescendantListEntry)[]
      try {
        entries = await subagents.listDescendants(toolCtx.sessionId as never, signal)
      } catch {
        try {
          entries = await subagents.listChildren(toolCtx.sessionId as never, signal)
        } catch {
          return 'No sub-agents available.'
        }
      }
      if (entries.length === 0) return 'No sub-agents.'
      const sorted = [...entries].sort(compareSubagents)
      const shown = sorted.slice(0, MAX_SUBAGENTS)
      const omitted = sorted.length - shown.length
      const lines: string[] = []
      for (const entry of shown) {
        throwIfAborted(signal, 'Sub-agent listing')
        const id = entry.id
        const name = 'name' in entry && typeof entry.name === 'string'
          ? entry.name
          : 'label' in entry && typeof entry.label === 'string' ? entry.label : id
        const mode = 'mode' in entry ? entry.mode : 'unknown'
        const running = 'activity' in entry && entry.activity === 'running'
        const state = 'kind' in entry && entry.kind === 'diagnostic' ? `diagnostic:${entry.reason}` : running ? 'running' : 'inactive'
        let latest = ''
        let lastActivity = ''
        if (!('kind' in entry) || entry.kind === 'child') {
          try {
            const snapshot = await readSessionEvents(toolCtx.ctx, id, signal)
            const last = snapshot.events.at(-1)
            if (last !== undefined) lastActivity = `${new Date(last.time).toISOString()} ${last.type}`
            for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
              const event = snapshot.events[index]
              if (event?.type === 'assistant/message') {
                const text = contentText(event.data.message.content).trim()
                if (text !== '') {
                  latest = clip(redactSecrets(text.replace(/\s+/g, ' ')), 300)
                  break
                }
              }
            }
          } catch {
            latest = ''
          }
        }
        const activity = lastActivity === '' ? 'no activity' : `last activity ${lastActivity}`
        lines.push(`- ${name} (${id}, ${mode}, ${state}): ${activity}; latest: ${latest === '' ? '(no output)' : latest}`)
      }
      if (omitted > 0) lines.push(`(${String(omitted)} more sub-agents omitted)`)
      return clip(lines.join('\n'), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/**
 * Build the fixed read-only tool set for one side-chat call.
 * @param toolCtx - session, workspace, events, host context, and sensitive patterns.
 * @returns the seven read-only tools.
 */
export function buildSideChatTools(toolCtx: SideChatToolContext): SideChatTool[] {
  const sensitive = sensitiveState(toolCtx)
  return [
    readFileTool(toolCtx, sensitive),
    listFilesTool(toolCtx, sensitive),
    searchFilesTool(toolCtx, sensitive),
    searchSessionLogTool(toolCtx),
    readSessionLogTool(toolCtx),
    readSessionEventTool(toolCtx),
    listSubagentsTool(toolCtx),
  ]
}
