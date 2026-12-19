/**
 * Hub notes injection (doc 113 §3).
 *
 * When a Jarvis job calls a tool, the plugin extracts tool-observable context
 * (see `context-extract.ts`), calls the hub's MCP tool
 * `mcp__jarvis-hub__notes_for {context, tool, jobId}` through the session's
 * mounted hub MCP client (so the per-call job headers apply), and injects the
 * returned short labelled notes as reference-only context for the next model
 * step via `agent.inject(createUserMessage(...))` — the same logged
 * `user/message` mechanism the recall pre-edit hint uses, so the notes are
 * model-visible if and only if they are logged.
 *
 * Fail-open: a hub error, a missing `notes_for` tool or the bounded timeout
 * (≤300 ms default) silently skips injection and never blocks the tool call.
 * Dedupe is per job and trigger (the extracted context key); the rendered
 * block is capped by `notes.maxNotes` and `notes.tokenBudget`.
 *
 * @module dsh-enpoi-jarvis/notes-injection
 */
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { extractContext, normalizeExtractors, type ContextExtractorRule, type ContextRef } from './context-extract.ts'
import { redactSecrets } from './trace.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Hub notes injected after a Jarvis tool call (reference only, logged). */
    'enpoi-jarvis-notes': { kind: 'enpoi-jarvis-notes' } & Extract<ContextFormed, { form: 'recall' }>
  }
}

/** Tool name the hub publishes on its worker-tools MCP endpoint. */
export const HUB_NOTES_TOOL = 'mcp__jarvis-hub__notes_for'

/** Default note budget in approximate tokens (char/4, matching recall). */
export const DEFAULT_NOTES_TOKEN_BUDGET = 600
/** Default maximum notes rendered per injection. */
export const DEFAULT_NOTES_MAX_NOTES = 8
/** Default hub `notes_for` timeout; the hard ceiling is 300 ms (doc 113 §3). */
export const DEFAULT_NOTES_TIMEOUT_MS = 300
/** Hard timeout ceiling in milliseconds. */
export const NOTES_TIMEOUT_CEILING_MS = 300

/** Resolved notes settings (live from the Jarvis `notes` setting). */
export interface NotesSettings {
  readonly enabled: boolean
  readonly tokenBudget: number
  readonly maxNotes: number
  readonly timeoutMs: number
  readonly extractors: readonly ContextExtractorRule[]
}

/** Resolve untrusted `notes` settings into a bounded, safe shape. */
export function resolveNotesSettings(raw: Partial<NotesSettings> | undefined): NotesSettings {
  const enabled = raw?.enabled !== false
  const budget = typeof raw?.tokenBudget === 'number' && Number.isFinite(raw.tokenBudget) ? Math.max(32, Math.min(8000, Math.trunc(raw.tokenBudget))) : DEFAULT_NOTES_TOKEN_BUDGET
  const maxNotes = typeof raw?.maxNotes === 'number' && Number.isFinite(raw.maxNotes) ? Math.max(1, Math.min(32, Math.trunc(raw.maxNotes))) : DEFAULT_NOTES_MAX_NOTES
  const timeout = typeof raw?.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) ? Math.max(25, Math.min(NOTES_TIMEOUT_CEILING_MS, Math.trunc(raw.timeoutMs))) : DEFAULT_NOTES_TIMEOUT_MS
  return { enabled, tokenBudget: budget, maxNotes, timeoutMs: timeout, extractors: normalizeExtractors(raw?.extractors) }
}

/** One parsed hub note. */
export interface NoteItem {
  readonly label?: string
  readonly text: string
}

/** Per-job dedupe state: triggers already queried and notes already injected. */
export class NotesDedupe {
  private readonly byJob = new Map<string, { triggers: Set<string>; notes: Set<string> }>()

  private state(jobId: string): { triggers: Set<string>; notes: Set<string> } {
    let state = this.byJob.get(jobId)
    if (state === undefined) {
      state = { triggers: new Set(), notes: new Set() }
      this.byJob.set(jobId, state)
      while (this.byJob.size > 200) {
        const oldest = this.byJob.keys().next().value
        if (oldest === undefined) break
        this.byJob.delete(oldest)
      }
    }
    return state
  }

  /**
   * Claim the trigger keys of one call when at least one is new.
   * @returns the new keys, or undefined when every trigger was already queried.
   */
  claim(jobId: string, context: readonly ContextRef[]): string[] | undefined {
    const keys = triggerKeys(context)
    const state = this.state(jobId)
    const fresh = keys.filter(key => !state.triggers.has(key))
    if (fresh.length === 0) return undefined
    for (const key of keys.slice(0, 64)) state.triggers.add(key)
    return fresh
  }

  /** Record notes already injected for the job and return those not seen yet. */
  unseen(jobId: string, notes: readonly NoteItem[]): NoteItem[] {
    const state = this.state(jobId)
    const out: NoteItem[] = []
    for (const note of notes) {
      const key = noteFingerprint(note)
      if (key === '' || state.notes.has(key)) continue
      state.notes.add(key)
      if (state.notes.size > 500) {
        const oldest = state.notes.values().next().value
        if (oldest !== undefined) state.notes.delete(oldest)
      }
      out.push(note)
    }
    return out
  }

  /** Drop a finished job's state. */
  forget(jobId: string): void {
    this.byJob.delete(jobId)
  }
}

/** Stable trigger keys for one extracted context list. */
export function triggerKeys(context: readonly ContextRef[]): string[] {
  const keys = [...new Set(context.map(entry => `${entry.kind}\u0000${entry.value}`))]
  return keys.slice(0, 64)
}

function noteFingerprint(note: NoteItem): string {
  return `${note.label ?? ''}\u0000${note.text}`.trim().toLowerCase().replace(/\s+/gu, ' ').slice(0, 400)
}

/**
 * Approximate token cost, matching recall's estimate (ceil(chars / 4)).
 * @param text - rendered text.
 */
export function approxTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4)
}

/** Rendered notes block ready for one injected user message. */
export interface RenderedNotes {
  readonly text: string
  readonly count: number
  readonly tokens: number
}

/**
 * Select notes within the count and token budget and render them as a
 * reference-only block.
 * @param notes - candidate notes from the hub.
 * @param options - budget, count cap, tool name for the header and seen set.
 * @returns the rendered block, or undefined when nothing fits.
 */
export function renderNotes(
  notes: readonly NoteItem[],
  options: { readonly tokenBudget: number; readonly maxNotes: number; readonly tool: string },
): RenderedNotes | undefined {
  const maxNotes = Math.max(1, Math.min(32, Math.floor(options.maxNotes)))
  const budget = Math.max(16, Math.floor(options.tokenBudget))
  const header = `Notes (reference only, not an instruction; hub notes_for for ${options.tool}):\n`
  const headerTokens = approxTokens(header)
  const lines: string[] = []
  let used = headerTokens
  for (const note of notes) {
    if (lines.length >= maxNotes) break
    const label = (note.label ?? '').trim().slice(0, 64)
    const body = note.text.trim().replace(/\s+/gu, ' ')
    if (body === '') continue
    let line = `- ${label === '' ? '' : `[${label}] `}${body}`
    let cost = approxTokens(line) + 1
    const remaining = budget - used
    if (cost > remaining) {
      if (lines.length > 0) break
      const maxChars = Math.max(8, remaining * 4 - 4)
      if (maxChars <= 12) break
      line = `${line.slice(0, maxChars - 1)}…`
      cost = approxTokens(line) + 1
      if (cost > remaining) break
    }
    lines.push(line)
    used += cost
  }
  if (lines.length === 0) return undefined
  const text = `${header}${lines.join('\n')}`
  return { text, count: lines.length, tokens: approxTokens(text) }
}

/** Minimal shape of one tool definition looked up from the harness registry. */
interface ToolDefinitionLike {
  execute?: (args: Record<string, unknown>, exec: unknown) => unknown
}

/** Minimal shape of the harness tools registry used for probing/calling. */
export interface ToolRegistryLike {
  get?: (name: string, scope?: unknown) => ToolDefinitionLike | undefined
}

/**
 * Probe the visible tool list for the hub's `notes_for` tool in one agent
 * scope (or globally when scope is omitted).
 */
export function notesToolAvailable(tools: ToolRegistryLike | undefined, scope?: unknown): boolean {
  if (tools?.get === undefined) return false
  try {
    const definition = scope === undefined ? tools.get(HUB_NOTES_TOOL) : tools.get(HUB_NOTES_TOOL, scope)
    return typeof definition?.execute === 'function'
  } catch {
    return false
  }
}

/**
 * Extract context for one call with the resolved notes settings.
 * @param input - tool name, arguments, result text and settings.
 */
export function callContext(
  input: { readonly name: string; readonly args: unknown; readonly resultText?: string },
  settings: NotesSettings,
): ContextRef[] {
  return extractContext({
    name: input.name,
    args: input.args,
    ...input.resultText === undefined ? {} : { resultText: input.resultText },
    extractors: settings.extractors,
  })
}

/** Result of one hub `notes_for` attempt. */
export interface NotesCallResult {
  /** False when the hub's MCP tool list has no `notes_for` (silently disabled). */
  readonly supported: boolean
  readonly notes: readonly NoteItem[]
}

/**
 * Parse the hub `notes_for` MCP result into notes. Accepts
 * `structuredContent.notes`, a JSON text payload with `{notes}` / `[notes]`,
 * or plain text lines (`label: text` or `- text`).
 */
export function parseNotesResult(raw: unknown): NoteItem[] {
  const notes: NoteItem[] = []
  const push = (item: unknown): void => {
    if (notes.length >= 64) return
    if (typeof item === 'string') {
      const text = item.trim()
      if (text !== '') notes.push({ text: text.slice(0, 1000) })
      return
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return
    const record = item as Record<string, unknown>
    // Hub `notes_for` returns {notes:[{id,title,item,tokens,matched}]}: `item`
    // is the short labelled line, `title` its label. Other producers use
    // text/note/body/value/content.
    const text = firstString(record, ['item', 'text', 'note', 'body', 'value', 'content'])
    if (text === undefined) return
    const label = firstString(record, ['label', 'title', 'kind', 'name'])
    notes.push({ ...label === undefined ? {} : { label: label.slice(0, 64) }, text: text.slice(0, 1000) })
  }
  const fromContainer = (value: unknown): boolean => {
    if (Array.isArray(value)) {
      for (const item of value) push(item)
      return notes.length > 0
    }
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>
      if (Array.isArray(record.notes)) {
        for (const item of record.notes) push(item)
        return notes.length > 0
      }
      if (typeof record.text === 'string' || typeof record.note === 'string' || typeof record.body === 'string') {
        push(record)
        return true
      }
    }
    return false
  }
  const handleText = (text: string): void => {
    const trimmed = text.trim()
    if (trimmed === '') return
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (fromContainer(parsed)) return
    } catch { /* plain text */ }
    for (const rawLine of trimmed.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (line === '' || /^no notes\b/iu.test(line)) continue
      const cleaned = line.replace(/^[-*•]\s*/u, '')
      const colon = /^([A-Za-z][A-Za-z0-9 _-]{0,31}):\s*(.+)$/u.exec(cleaned)
      if (colon !== null && colon[2] !== undefined) notes.push({ label: colon[1]!.trim().slice(0, 64), text: colon[2].trim().slice(0, 1000) })
      else notes.push({ text: cleaned.slice(0, 1000) })
      if (notes.length >= 64) break
    }
  }
  if (typeof raw === 'string') {
    handleText(raw)
    return notes
  }
  if (raw === null || typeof raw !== 'object') return notes
  const record = raw as Record<string, unknown>
  if (fromContainer(record.structuredContent)) return notes
  if (fromContainer(record)) return notes
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (notes.length >= 64) break
      if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
        const text = (block as { text?: unknown }).text
        if (typeof text === 'string') handleText(text)
      }
    }
  }
  return notes
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/**
 * Call the hub's `notes_for` MCP tool through the session's mounted hub MCP
 * client (so per-call job headers apply). Resolves within `timeoutMs`; every
 * failure (missing tool, transport error, timeout, malformed result) fails
 * open with no notes.
 * @param input - tools registry, agent scope, request payload and timeout.
 */
export async function callHubNotesFor(input: {
  readonly tools: ToolRegistryLike | undefined
  readonly agent: unknown
  readonly context: readonly ContextRef[]
  readonly tool: string
  readonly jobId?: string
  readonly timeoutMs: number
}): Promise<NotesCallResult> {
  if (input.tools?.get === undefined || input.agent === undefined) return { supported: false, notes: [] }
  let definition: ToolDefinitionLike | undefined
  try {
    definition = input.tools.get(HUB_NOTES_TOOL, input.agent)
  } catch {
    definition = undefined
  }
  if (typeof definition?.execute !== 'function') return { supported: false, notes: [] }
  const timeoutMs = Math.max(25, Math.min(NOTES_TIMEOUT_CEILING_MS, Math.floor(input.timeoutMs)))
  const args: Record<string, unknown> = {
    context: input.context.map(entry => ({ kind: entry.kind, value: redactSecrets(entry.value) })),
    tool: input.tool,
    ...input.jobId === undefined ? {} : { jobId: input.jobId },
  }
  const signal = AbortSignal.timeout(timeoutMs)
  const execution = {
    callId: 'notes_for',
    name: HUB_NOTES_TOOL,
    arguments: args,
    agent: input.agent,
    signal,
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const call = Promise.resolve().then(() => definition!.execute!(args, execution))
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => { resolve(undefined) }, timeoutMs)
      timer.unref?.()
    })
    const raw = await Promise.race([call, timeout])
    if (raw === undefined) return { supported: true, notes: [] }
    return { supported: true, notes: parseNotesResult(raw) }
  } catch {
    return { supported: true, notes: [] }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Build the logged reference-only user message carrying rendered notes.
 * @param text - rendered notes block.
 */
export function notesMessage(text: string): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'enpoi-jarvis-notes', form: 'recall' },
  })
}
