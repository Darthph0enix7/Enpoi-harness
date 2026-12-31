/**
 * Fixed read-only tool set for side chat: read/list/search files confined to
 * the session workspace (symlink-safe), search and read the session log, and
 * list sub-agents with their latest output. No shell, no writes, no messages,
 * no MCP, no approvals.
 *
 * @module @deepseek-ai/dsh-api-side-chat/tools
 */

import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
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
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<string> | string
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
const MAX_SEARCH_FILES = 5000
const MAX_SEARCH_DEPTH = 12
const SKIP_DIRS = new Set(['node_modules', '.git'])

/** Resolve the real workspace root, refusing a missing workspace. */
function workspaceRoot(workspace: string | undefined): string {
  if (workspace === undefined || workspace.trim() === '') {
    throw new SideChatToolError('This session has no workspace.')
  }
  try {
    return realpathSync(workspace)
  } catch {
    throw new SideChatToolError(`Workspace does not exist: ${workspace}`)
  }
}

/** Resolve a requested path inside the workspace, following symlinks and refusing escapes. */
function resolveInside(root: string, requested: string): string {
  const candidate = isAbsolute(requested) ? requested : join(root, requested)
  let real: string
  try {
    real = realpathSync(candidate)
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

/** Read an optional positive integer argument. */
function intArg(args: Record<string, unknown>, name: string, fallback: number, min: number, max: number): number {
  const value = args[name]
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

/** Clip text to a code-unit budget. */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit
  return `${text.slice(0, end)}…`
}

/** Read a file inside the workspace. */
function readFileTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'read_file',
    description: 'Read a text file inside the session workspace. Paths outside the workspace are refused.',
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
    execute(args) {
      const root = workspaceRoot(toolCtx.workspace)
      const requested = stringArg(args, 'path', true)
      const real = resolveInside(root, requested)
      const stat = statSync(real)
      if (!stat.isFile()) throw new SideChatToolError(`Not a file: ${requested}`)
      if (stat.size > MAX_READ_BYTES) throw new SideChatToolError(`File is too large to read: ${requested}`)
      const text = readFileSync(real, 'utf8')
      const lines = text.split('\n')
      const offset = intArg(args, 'offset', 1, 1, Math.max(1, lines.length))
      const limit = intArg(args, 'limit', 200, 1, 2000)
      const slice = lines.slice(offset - 1, offset - 1 + limit)
      const header = `File: ${relative(root, real) || '.'} (lines ${String(offset)}-${String(offset - 1 + slice.length)} of ${String(lines.length)})`
      return clip(`${header}\n${slice.join('\n')}`, MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** List a directory inside the workspace. */
function listFilesTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'list_files',
    description: 'List files and directories inside the session workspace. Paths outside the workspace are refused.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path, relative to the workspace or absolute inside it. Defaults to the workspace root.' },
      },
      additionalProperties: false,
    },
    execute(args) {
      const root = workspaceRoot(toolCtx.workspace)
      const requested = stringArg(args, 'path', false) ?? '.'
      const real = resolveInside(root, requested)
      const stat = statSync(real)
      if (!stat.isDirectory()) throw new SideChatToolError(`Not a directory: ${requested}`)
      const entries = readdirSync(real, { withFileTypes: true })
      const lines: string[] = []
      for (const entry of entries) {
        if (lines.length >= MAX_LIST_ENTRIES) break
        const full = join(real, entry.name)
        let target: string
        try {
          target = realpathSync(full)
        } catch {
          continue
        }
        if (!isInside(root, target)) continue
        let isDir = entry.isDirectory()
        try {
          isDir = statSync(target).isDirectory()
        } catch {
          continue
        }
        lines.push(isDir ? `${entry.name}/` : entry.name)
      }
      lines.sort()
      const header = `Directory: ${relative(root, real) || '.'} (${String(lines.length)} entries)`
      return clip(`${header}\n${lines.join('\n')}`, MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Search text files inside the workspace. */
function searchFilesTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'search_files',
    description: 'Search text files inside the session workspace for a literal string. Paths outside the workspace are refused.',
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
    execute(args, signal) {
      const root = workspaceRoot(toolCtx.workspace)
      const query = stringArg(args, 'query', true)
      if (query === '') throw new SideChatToolError('Search query must not be empty.')
      const requested = stringArg(args, 'path', false) ?? '.'
      const start = resolveInside(root, requested)
      const maxResults = intArg(args, 'maxResults', 50, 1, 200)
      const needle = query.toLowerCase()
      const results: string[] = []
      const visitedDirs = new Set<string>()
      let visited = 0
      const walk = (dir: string, depth: number): void => {
        if (results.length >= maxResults || visited >= MAX_SEARCH_FILES || depth > MAX_SEARCH_DEPTH) return
        if (visitedDirs.has(dir)) return
        visitedDirs.add(dir)
        let entries
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (results.length >= maxResults || visited >= MAX_SEARCH_FILES) return
          if (signal.aborted) return
          if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
          const full = join(dir, entry.name)
          let real: string
          try {
            real = realpathSync(full)
          } catch {
            continue
          }
          if (!isInside(root, real)) continue
          let stat
          try {
            stat = lstatSync(real)
          } catch {
            continue
          }
          if (stat.isDirectory()) {
            walk(real, depth + 1)
            continue
          }
          if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) continue
          visited += 1
          let text: string
          try {
            text = readFileSync(real, 'utf8')
          } catch {
            continue
          }
          if (text.includes('\0')) continue
          const lines = text.split('\n')
          for (let index = 0; index < lines.length && results.length < maxResults; index += 1) {
            const line = lines[index] ?? ''
            if (line.toLowerCase().includes(needle)) {
              results.push(`${relative(root, real)}:${String(index + 1)}: ${clip(line.trim(), 240)}`)
            }
          }
        }
      }
      const startStat = statSync(start)
      if (startStat.isDirectory()) walk(start, 0)
      else {
        const text = readFileSync(start, 'utf8')
        const lines = text.split('\n')
        for (let index = 0; index < lines.length && results.length < maxResults; index += 1) {
          const line = lines[index] ?? ''
          if (line.toLowerCase().includes(needle)) {
            results.push(`${relative(root, start)}:${String(index + 1)}: ${clip(line.trim(), 240)}`)
          }
        }
      }
      return results.length === 0 ? 'No matches.' : clip(results.join('\n'), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Search the session log. */
function searchSessionLogTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'search_session_log',
    description: 'Search the session log for a literal string and return matching event seqs with previews.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal text to search for (case-insensitive).' },
        maxResults: { type: 'integer', description: 'Maximum matching events to return (default 20).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute(args) {
      const query = stringArg(args, 'query', true)
      if (query === '') throw new SideChatToolError('Search query must not be empty.')
      const maxResults = intArg(args, 'maxResults', 20, 1, 100)
      const needle = query.toLowerCase()
      const results: string[] = []
      for (const event of toolCtx.events) {
        if (results.length >= maxResults) break
        const text = eventText(event)
        if (text === '') continue
        if (text.toLowerCase().includes(needle)) {
          results.push(`[${String(event.seq)}] ${event.type}: ${clip(text.replace(/\s+/g, ' ').trim(), 300)}`)
        }
      }
      return results.length === 0 ? 'No matching events.' : clip(results.join('\n'), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** Read a range of the session log. */
function readSessionLogTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'read_session_log',
    description: 'Read a range of session log events by seq, with type and text preview.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'integer', description: 'First event seq to include.' },
        to: { type: 'integer', description: 'Last event seq to include (default from + 49).' },
      },
      required: ['from'],
      additionalProperties: false,
    },
    execute(args) {
      const from = intArg(args, 'from', 0, 0, Number.MAX_SAFE_INTEGER)
      const to = intArg(args, 'to', from + 49, from, Number.MAX_SAFE_INTEGER)
      const lines: string[] = []
      for (const event of toolCtx.events) {
        if (event.seq < from) continue
        if (event.seq > to) break
        const text = eventText(event)
        const preview = text === '' ? '' : `: ${clip(text.replace(/\s+/g, ' ').trim(), 300)}`
        lines.push(`[${String(event.seq)}] ${event.type}${preview}`)
      }
      return lines.length === 0 ? 'No events in that range.' : clip(lines.join('\n'), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/** List sub-agents with their latest output. */
function listSubagentsTool(toolCtx: SideChatToolContext): SideChatTool {
  return {
    name: 'list_subagents',
    description: 'List sub-agents of this session with their latest assistant output.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute(_args, signal) {
      const subagents = toolCtx.ctx.get('subagents')
      if (subagents === undefined) return 'No sub-agents available.'
      let entries: readonly unknown[]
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
      const lines: string[] = []
      for (const raw of entries.slice(0, 20)) {
        if (signal.aborted) break
        const entry = raw as { id?: unknown; name?: unknown; label?: unknown; mode?: unknown; kind?: unknown; reason?: unknown }
        const id = typeof entry.id === 'string' ? entry.id : 'unknown'
        const name = typeof entry.name === 'string' ? entry.name : typeof entry.label === 'string' ? entry.label : id
        const mode = typeof entry.mode === 'string' ? entry.mode : typeof entry.kind === 'string' ? entry.kind : 'unknown'
        let latest = ''
        try {
          const snapshot = await readSessionEvents(toolCtx.ctx, id)
          for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
            const event = snapshot.events[index]
            if (event?.type === 'assistant/message') {
              const text = contentText(event.data.message.content).trim()
              if (text !== '') {
                latest = clip(text.replace(/\s+/g, ' '), 300)
                break
              }
            }
          }
        } catch {
          latest = ''
        }
        lines.push(`- ${name} (${id}, ${mode}): ${latest === '' ? '(no output)' : latest}`)
      }
      return clip(lines.join('\n'), MAX_TOOL_OUTPUT_CHARS)
    },
  }
}

/**
 * Build the fixed read-only tool set for one side-chat call.
 * @param toolCtx - session, workspace, events, and host context.
 * @returns the six read-only tools.
 */
export function buildSideChatTools(toolCtx: SideChatToolContext): SideChatTool[] {
  return [
    readFileTool(toolCtx),
    listFilesTool(toolCtx),
    searchFilesTool(toolCtx),
    searchSessionLogTool(toolCtx),
    readSessionLogTool(toolCtx),
    listSubagentsTool(toolCtx),
  ]
}
