/**
 * Tool-observable context extraction (doc 113 §3).
 *
 * A small, data-driven table per tool family maps one tool call (name,
 * arguments, result text) to hub `notes_for` context entries (`{kind, value}`).
 * Shipped defaults cover browser, fs/read/edit/bash/computer-use; any other
 * tool still yields `{kind:'tool'}` and, for `mcp__<server>__*` names,
 * `{kind:'mcp_server'}` — so new tools are covered without code changes. The
 * whole table is the Jarvis setting `notes.extractors`, editable live.
 *
 * @module dsh-enpoi-jarvis/context-extract
 */
import { existsSync } from 'node:fs'
import { basename, dirname, isAbsolute, normalize } from 'node:path'

/** One extracted context entry sent to the hub's `notes_for` tool. */
export interface ContextRef {
  readonly kind: string
  readonly value: string
}

/** Where an extractor field reads its value. */
export type ExtractorSource = 'arguments' | 'result' | 'both'

/** How a matched string becomes a context value. */
export type ExtractorValue = 'raw' | 'url' | 'domain' | 'path' | 'dirname' | 'basename' | 'git_root' | 'regex'

/** One extraction instruction inside a family rule. */
export interface ContextExtractorField {
  /** Context kind reported to the hub (`url`, `domain`, `path`, `project`, `app`, …). */
  readonly kind: string
  /** Default `both`: read the arguments and the result text. */
  readonly from?: ExtractorSource
  /** Argument/result property names (dotted paths allowed). Omitted uses `scan`. */
  readonly keys?: readonly string[]
  /** Value transform; default `raw`. */
  readonly value?: ExtractorValue
  /** Regex source for `value: 'regex'` (first capture group, else whole match). */
  readonly pattern?: string
  /** Scan free text (all string leaves / result text) for matches of the transform kind. */
  readonly scan?: boolean
  /** Maximum entries this field may yield per call (default 8, max 32). */
  readonly max?: number
}

/** One tool-family rule; a tool matches when its name matches any `tools` pattern. */
export interface ContextExtractorRule {
  readonly family: string
  /** Exact tool names or `*`-wildcard patterns (e.g. `mcp__browser__*`). */
  readonly tools: readonly string[]
  readonly fields: readonly ContextExtractorField[]
}

/** Shipped extractor table (`notes.extractors` default). */
export const DEFAULT_NOTES_EXTRACTORS: readonly ContextExtractorRule[] = [
  {
    family: 'browser',
    tools: ['mcp__browser__*', 'browser_*', 'browser*', 'playwright_*', 'mcp__playwright*'],
    fields: [
      { kind: 'url', from: 'both', keys: ['url', 'uri', 'href', 'currentUrl', 'pageUrl', 'navigate.url'], value: 'url', scan: true },
      { kind: 'domain', from: 'both', keys: ['url', 'uri', 'href', 'domain', 'host'], value: 'domain', scan: true },
    ],
  },
  {
    family: 'computer-use',
    tools: ['mcp__cua*', 'cua_*', 'computer_*', 'mcp__computer*', 'desktop_*', 'screen_*', 'window_*'],
    fields: [
      { kind: 'app', from: 'both', keys: ['app', 'appName', 'application', 'window', 'windowTitle', 'title', 'processName', 'name'], value: 'raw', scan: false },
    ],
  },
  {
    family: 'fs',
    tools: [
      'read', 'write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'notebook_edit',
      'read_image', 'glob', 'grep', 'str_replace_editor', 'bash', 'pwsh', 'shell', 'run_shell',
    ],
    fields: [
      { kind: 'path', from: 'both', keys: ['file_path', 'filePath', 'path', 'file', 'directory', 'dir', 'cwd', 'root', 'target', 'filename'], value: 'path', scan: true },
      { kind: 'project', from: 'both', keys: ['file_path', 'filePath', 'path', 'file', 'directory', 'dir', 'cwd', 'root'], value: 'git_root', scan: true },
    ],
  },
]

const URL_RE = /https?:\/\/[^\s"'<>)\]}`]+/giu
const MAX_TOTAL_CONTEXT = 64
const MAX_VALUE_LENGTH = 1000

/** Match a tool name against one exact or `*`-wildcard pattern. */
export function matchesExtractorPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')
  return new RegExp(`^${escaped}$`, 'u').test(name)
}

/**
 * Normalize untrusted `notes.extractors` config (from settings JSON) into a
 * safe rule list. A non-array falls back to the shipped defaults; malformed
 * rules/fields are dropped individually so one typo cannot disable extraction.
 * @param input - configured value.
 * @returns normalized rules (fresh copies).
 */
export function normalizeExtractors(input: unknown): ContextExtractorRule[] {
  if (!Array.isArray(input)) return cloneExtractors(DEFAULT_NOTES_EXTRACTORS)
  const rules: ContextExtractorRule[] = []
  for (const raw of input) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rule = raw as Record<string, unknown>
    const family = typeof rule.family === 'string' && rule.family.trim() !== '' ? rule.family.trim().slice(0, 64) : 'custom'
    const tools = Array.isArray(rule.tools)
      ? rule.tools.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim().slice(0, 160))
      : []
    if (tools.length === 0 || !Array.isArray(rule.fields)) continue
    const fields: ContextExtractorField[] = []
    for (const rawField of rule.fields) {
      if (rawField === null || typeof rawField !== 'object' || Array.isArray(rawField)) continue
      const field = rawField as Record<string, unknown>
      const kind = typeof field.kind === 'string' ? field.kind.trim().slice(0, 64) : ''
      if (kind === '') continue
      const from = field.from === 'arguments' || field.from === 'result' || field.from === 'both' ? field.from : undefined
      const value = field.value === 'url' || field.value === 'domain' || field.value === 'path' || field.value === 'dirname'
        || field.value === 'basename' || field.value === 'git_root' || field.value === 'regex' || field.value === 'raw'
        ? field.value : undefined
      const keys = Array.isArray(field.keys)
        ? field.keys.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim().slice(0, 128))
        : undefined
      const pattern = typeof field.pattern === 'string' && field.pattern !== '' ? field.pattern.slice(0, 1000) : undefined
      const max = typeof field.max === 'number' && Number.isFinite(field.max) ? Math.max(1, Math.min(32, Math.trunc(field.max))) : undefined
      fields.push({
        kind,
        ...from === undefined ? {} : { from },
        ...keys === undefined || keys.length === 0 ? {} : { keys },
        ...value === undefined ? {} : { value },
        ...pattern === undefined ? {} : { pattern },
        ...field.scan === true ? { scan: true } : {},
        ...max === undefined ? {} : { max },
      })
    }
    if (fields.length === 0) continue
    rules.push({ family, tools, fields })
  }
  return rules
}

function cloneExtractors(rules: readonly ContextExtractorRule[]): ContextExtractorRule[] {
  return rules.map(rule => ({
    family: rule.family,
    tools: [...rule.tools],
    fields: rule.fields.map(field => ({
      kind: field.kind,
      ...field.from === undefined ? {} : { from: field.from },
      ...field.keys === undefined ? {} : { keys: [...field.keys] },
      ...field.value === undefined ? {} : { value: field.value },
      ...field.pattern === undefined ? {} : { pattern: field.pattern },
      ...field.scan === true ? { scan: true } : {},
      ...field.max === undefined ? {} : { max: field.max },
    })),
  }))
}

/** Input for one extraction pass. */
export interface ExtractContextInput {
  /** Tool name as called by the model. */
  readonly name: string
  /** Parsed tool arguments (raw model JSON value). */
  readonly args: unknown
  /** Result content rendered as text (bounded by the caller). */
  readonly resultText?: string
  /** Extractor table; omitted uses the shipped defaults. */
  readonly extractors?: readonly ContextExtractorRule[]
  /** Maximum returned entries overall (default 64). */
  readonly maxEntries?: number
  /** Working directory used to resolve relative paths against? Relative paths stay ignored. */
  readonly cwd?: string
}

/**
 * Extract hub `notes_for` context from one tool call.
 * Always includes `{kind:'tool', value:name}` and, for `mcp__<server>__*`,
 * `{kind:'mcp_server', value:<server>}`; family rules add URL/domain/path/
 * project/app entries.
 * @param input - call name, arguments and result text.
 * @returns deduplicated context entries in extraction order.
 */
export function extractContext(input: ExtractContextInput): ContextRef[] {
  const entries: ContextRef[] = []
  const seen = new Set<string>()
  const limit = Math.max(1, Math.min(MAX_TOTAL_CONTEXT, input.maxEntries ?? MAX_TOTAL_CONTEXT))
  const push = (kind: string, rawValue: string): void => {
    if (entries.length >= limit) return
    const value = rawValue.trim()
    if (value === '' || value.length > MAX_VALUE_LENGTH) return
    const key = `${kind}\u0000${value}`
    if (seen.has(key)) return
    seen.add(key)
    entries.push({ kind, value })
  }
  const name = input.name.trim()
  if (name === '') return entries
  push('tool', name)
  const mcp = /^mcp__([A-Za-z0-9_-]+?)__/u.exec(name)
  if (mcp?.[1] !== undefined) push('mcp_server', mcp[1])

  const rules = input.extractors === undefined ? DEFAULT_NOTES_EXTRACTORS : input.extractors
  const args = input.args
  const resultText = (input.resultText ?? '').slice(0, 65_536)
  for (const rule of rules) {
    if (!rule.tools.some(pattern => matchesExtractorPattern(name, pattern))) continue
    for (const field of rule.fields) {
      const max = Math.max(1, Math.min(32, field.max ?? 8))
      const from = field.from ?? 'both'
      const useArgs = from !== 'result'
      const useResult = from !== 'arguments'
      let count = 0
      const emit = (candidate: string): void => {
        if (count >= max) return
        const value = transformValue(candidate, field)
        if (value === undefined) return
        const before = entries.length
        push(field.kind, value)
        if (entries.length > before) count += 1
      }
      if (field.keys !== undefined && field.keys.length > 0) {
        if (useArgs) {
          for (const value of readArgumentKeys(args, field.keys)) {
            if (count >= max) break
            for (const candidate of candidatesFor(field, value, false)) emit(candidate)
          }
          // A scan field also reads free text arguments (e.g. bash `command`).
          if (field.scan === true) {
            for (const text of collectStrings(args, 200)) {
              if (count >= max) break
              for (const candidate of scanText(field, text)) emit(candidate)
            }
          }
        }
        if (useResult && field.scan === true) {
          for (const candidate of scanText(field, resultText)) emit(candidate)
        }
      } else if (field.scan === true || field.keys === undefined) {
        if (useArgs) {
          for (const text of collectStrings(args, 200)) {
            if (count >= max) break
            for (const candidate of scanText(field, text)) emit(candidate)
          }
        }
        if (useResult) {
          for (const candidate of scanText(field, resultText)) emit(candidate)
        }
      }
    }
  }
  return entries
}

function candidatesFor(field: ContextExtractorField, value: string, scanned: boolean): string[] {
  return scanned ? scanText(field, value) : [value]
}

function scanText(field: ContextExtractorField, text: string): string[] {
  if (text.length === 0) return []
  const mode = field.value ?? 'raw'
  if (field.pattern !== undefined) {
    try {
      const re = new RegExp(field.pattern, 'gu')
      const out: string[] = []
      for (const match of text.matchAll(re)) {
        const captured = match[1] ?? match[0]
        if (typeof captured === 'string' && captured !== '') out.push(captured)
        if (out.length >= 32) break
      }
      return out
    } catch {
      return []
    }
  }
  if (mode === 'url' || mode === 'domain') {
    const out: string[] = []
    for (const match of text.matchAll(URL_RE)) {
      const url = trimUrl(match[0])
      if (url !== '') out.push(url)
      if (out.length >= 32) break
    }
    if (mode === 'domain' && out.length === 0) {
      // Keys may hold a bare hostname ("example.com").
      for (const token of text.split(/[\s,;()"']+/u)) {
        if (/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/u.test(token) && token.includes('.') && !token.startsWith('/')) out.push(token)
        if (out.length >= 32) break
      }
    }
    return out
  }
  if (mode === 'path' || mode === 'git_root' || mode === 'dirname' || mode === 'basename') {
    const paths: string[] = []
    for (const raw of text.split(/[\s"'`<>|;&()]+/u)) {
      const token = raw.includes('=') ? raw.slice(raw.lastIndexOf('=') + 1) : raw
      const cleaned = token.replace(/[),.:;!?]+$/u, '')
      if (isAbsolutePath(cleaned)) paths.push(cleaned)
      if (paths.length >= 32) break
    }
    return paths
  }
  return field.scan === true ? [text] : []
}

function transformValue(candidate: string, field: ContextExtractorField): string | undefined {
  const raw = candidate.trim().replace(/^["']|["']$/gu, '')
  if (raw === '') return undefined
  const mode = field.value ?? 'raw'
  switch (mode) {
    case 'raw': {
      if (field.pattern !== undefined) return transformRegex(raw, field.pattern)
      return raw
    }
    case 'regex':
      return field.pattern === undefined ? raw : transformRegex(raw, field.pattern)
    case 'url': {
      const match = new RegExp(URL_RE.source, 'iu').exec(raw)
      const text = match === null ? raw : match[0]
      return normalizeUrl(text)
    }
    case 'domain':
      return normalizeDomain(raw)
    case 'path': {
      if (!isAbsolutePath(raw)) return undefined
      const normalized = normalize(raw)
      return normalized.length > 1 ? normalized : undefined
    }
    case 'dirname': {
      if (!isAbsolutePath(raw)) return undefined
      return dirname(normalize(raw))
    }
    case 'basename': {
      if (!isAbsolutePath(raw)) return undefined
      const base = basename(normalize(raw))
      return base === '' ? undefined : base
    }
    case 'git_root':
      return isAbsolutePath(raw) ? findGitRoot(normalize(raw)) : undefined
  }
}

function transformRegex(value: string, pattern: string): string | undefined {
  try {
    const match = new RegExp(pattern, 'u').exec(value)
    if (match === null) return undefined
    const captured = match[1] ?? match[0]
    return captured === undefined || captured === '' ? undefined : captured
  } catch {
    return undefined
  }
}

function normalizeUrl(value: string): string | undefined {
  try {
    const url = new URL(trimUrl(value))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.href
  } catch {
    return undefined
  }
}

function normalizeDomain(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.hostname.toLowerCase().replace(/\.$/u, '') || undefined
  } catch {
    return undefined
  }
}

function trimUrl(value: string): string {
  return value.replace(/[),.:;!?]+$/u, '').replace(/^["']|["']$/gu, '')
}

function isAbsolutePath(value: string): boolean {
  return value.length > 1 && isAbsolute(value) && !value.startsWith('//') && !value.includes('\0')
}

const gitRootCache = new Map<string, string | undefined>()
const GIT_ROOT_CACHE_MAX = 512

/** Nearest ancestor containing `.git` (works for files and directories). */
export function findGitRoot(path: string): string | undefined {
  if (gitRootCache.has(path)) return gitRootCache.get(path)
  let cursor = path
  let found: string | undefined
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (existsSync(`${cursor}/.git`)) { found = cursor; break }
    } catch { break }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  if (gitRootCache.size >= GIT_ROOT_CACHE_MAX) gitRootCache.clear()
  gitRootCache.set(path, found)
  return found
}

/** Clear the git-root lookup cache (tests). */
export function clearGitRootCache(): void {
  gitRootCache.clear()
}

function readArgumentKeys(args: unknown, keys: readonly string[]): string[] {
  const out: string[] = []
  if (args === null || typeof args !== 'object') return out
  for (const key of keys) {
    if (key.includes('.')) {
      let cursor: unknown = args
      for (const part of key.split('.')) {
        if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) { cursor = undefined; break }
        cursor = (cursor as Record<string, unknown>)[part]
      }
      if (typeof cursor === 'string') out.push(cursor)
      continue
    }
    walkForKey(args, key, out, 0, new Set())
    if (out.length >= 64) break
  }
  return out
}

function walkForKey(value: unknown, key: string, out: string[], depth: number, seen: Set<object>): void {
  if (out.length >= 64 || depth > 5 || value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) walkForKey(item, key, out, depth + 1, seen)
    return
  }
  const record = value as Record<string, unknown>
  for (const [property, child] of Object.entries(record)) {
    if (property === key && typeof child === 'string') out.push(child)
    else if (typeof child === 'object' && child !== null) walkForKey(child, key, out, depth + 1, seen)
  }
}

function collectStrings(value: unknown, limit: number): string[] {
  const out: string[] = []
  const seen = new Set<object>()
  const walk = (node: unknown, depth: number): void => {
    if (out.length >= limit || depth > 6 || node === null) return
    if (typeof node === 'string') {
      out.push(node.length > 16_384 ? node.slice(0, 16_384) : node)
      return
    }
    if (typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child, depth + 1)
  }
  walk(value, 0)
  return out
}

/**
 * Render the tool result's model-visible content blocks as plain text for
 * context extraction (bounded; never persisted).
 * @param content - result content blocks.
 * @returns joined text, at most 65536 chars.
 */
export function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
    if (parts.join('\n').length > 65_536) break
  }
  return parts.join('\n').slice(0, 65_536)
}
