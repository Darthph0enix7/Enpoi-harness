/**
 * Pure context builder for side chat: a short summary, recent activity, and
 * currently running tool calls derived from a session's events, sized to the
 * model's context window. It never mutates the session log.
 *
 * @module @deepseek-ai/dsh-api-side-chat/context
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { redactSecrets } from '@deepseek-ai/dsh-context-recall'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** One tool call still waiting for its result in the open step. */
export interface RunningToolCall {
  /** Provider-issued call id. */
  readonly callId: string
  /** Tool name. */
  readonly name: string
  /** Raw JSON arguments as produced by the model. */
  readonly arguments: string
}

/** Built side-chat context. */
export interface SideChatContext {
  /** System prompt for the side-chat agent. */
  readonly system: string
  /** User message carrying the summary, recent activity, and question. */
  readonly user: string
  /** The question exactly as it ends {@link SideChatContext.user}, with secrets redacted. */
  readonly question: string
  /** Last main-session event seq the context is based on. */
  readonly asOfSeq: number
  /** Unix epoch milliseconds of that event (or the build time for an empty log). */
  readonly asOf: number
  /** Tool calls still executing in the open step. */
  readonly running: readonly RunningToolCall[]
  /** Short session summary text. */
  readonly summary: string
  /** Recent activity text. */
  readonly recent: string
}

/** Input to {@link buildSideChatContext}. */
export interface BuildSideChatContextInput {
  /** Session events in log order. */
  readonly events: readonly SessionEvent[]
  /** The user's question. */
  readonly question: string
  /** Session workspace root, when the session recorded one. */
  readonly workspace?: string
  /** Model context window in tokens; defaults to a conservative 8192. */
  readonly contextWindowTokens?: number
  /** Maximum recent-activity lines to include; defaults to 40. */
  readonly maxRecentLines?: number
}

/** Conservative default when the model window is unknown. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 8192
const CHARS_PER_TOKEN = 4
const CONTEXT_SHARE = 0.35
const MIN_CONTEXT_CHARS = 2000
const MAX_CONTEXT_CHARS = 40_000
/** Share of the context kept for what the session already knows about itself. */
const STANDING_SHARE = 0.5
const MAX_OWNER_MESSAGES = 6
const MAX_OWNER_MESSAGE_CHARS = 600
const MAX_LINE_CHARS = 400
const MAX_ARG_CHARS = 200

/** Join only text blocks in content order. */
function textOf(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Collapse whitespace to one line and clip to a code-unit budget. */
function oneLine(text: string, limit: number): string {
  const flat = redactSecrets(text).replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  let end = Math.max(0, limit - 1)
  const code = flat.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${flat.slice(0, Math.max(0, end))}…`
}

/**
 * Tool-call ids of the open step still waiting for their result. Mirrors the
 * crash-tail scan in `dsh-session`: a turn or step boundary closes every
 * earlier call, answered or not.
 * @param events - session events in log order.
 * @returns ids of calls still executing.
 */
export function openStepToolCallIds(events: readonly SessionEvent[]): Set<string> {
  const open = new Set<string>()
  for (const event of events) {
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'step/end') open.clear()
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') open.add(block.id)
      }
    }
    if (event.type === 'tool/result') open.delete(event.data.message.source.callId)
  }
  return open
}

/** Collect the open step's running tool calls with their names and arguments. */
function runningToolCalls(events: readonly SessionEvent[]): RunningToolCall[] {
  const open = openStepToolCallIds(events)
  if (open.size === 0) return []
  const found = new Map<string, RunningToolCall>()
  for (const event of events) {
    if (event.type === 'tool/call' && open.has(event.data.callId)) {
      found.set(event.data.callId, {
        callId: event.data.callId,
        name: event.data.name,
        arguments: event.data.arguments,
      })
    }
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call' && open.has(block.id) && !found.has(block.id)) {
          found.set(block.id, { callId: block.id, name: block.name, arguments: block.arguments })
        }
      }
    }
  }
  return [...found.values()]
}

/** Drop blank lines, which separate the sections of the built message, and clip. */
function compact(text: string, limit: number, keep: 'start' | 'end'): string {
  const flat = redactSecrets(text).split('\n').map(line => line.trimEnd()).filter(line => line !== '').join('\n')
  if (flat.length <= limit) return flat
  return keep === 'start' ? `${flat.slice(0, Math.max(0, limit - 1))}…` : `…${flat.slice(flat.length - Math.max(0, limit - 1))}`
}

/** Text of a stored value that is either a string or content blocks. */
function storedText(value: unknown): string {
  if (typeof value === 'string') return value
  return Array.isArray(value) ? textOf(value as readonly ContentBlock[]) : ''
}

/** Whether the person wrote this message, rather than the harness or another agent. */
function fromOwner(source: { readonly kind: string; readonly participant?: unknown }): boolean {
  return source.kind === 'user' && source.participant === undefined
}

/**
 * What the session already recorded about itself: title, project briefing, task
 * list, the person's latest messages, and the newest summary of older turns.
 * Recent activity alone covers only minutes of a long session.
 */
function standingContext(events: readonly SessionEvent[], budgetChars: number): string {
  let title = ''
  let board = ''
  let tasks = ''
  let history = ''
  const owner: string[] = []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    // Plugins own some of these event types, so they are matched by name.
    const type: string = event.type
    const data = event.data as unknown as Record<string, unknown>
    if (type === 'session/title' && title === '') title = storedText(data.title)
    else if (type === 'context/board' && board === '') board = storedText((data.version as { text?: unknown } | undefined)?.text)
    else if (type === 'compaction/summary' && history === '') history = storedText(data.summary)
    else if (type === 'todo/write' && tasks === '' && Array.isArray(data.todos)) {
      tasks = (data.todos as readonly { status?: unknown; content?: unknown }[])
        .map(item => `- [${String(item.status)}] ${oneLine(String(item.content), MAX_LINE_CHARS)}`).join('\n')
    } else if (event.type === 'user/message' && owner.length < MAX_OWNER_MESSAGES && fromOwner(event.data.source)) {
      const text = oneLine(textOf(event.data.content), MAX_OWNER_MESSAGE_CHARS)
      if (text !== '') owner.unshift(`- [${new Date(event.time).toISOString()}] ${text}`)
    }
  }
  const parts: string[] = []
  let left = budgetChars
  const add = (heading: string, text: string, limit: number, keep: 'start' | 'end'): void => {
    const room = Math.min(limit, left - heading.length - 2)
    if (text.trim() === '' || room < 80) return
    const part = `${heading}\n${compact(text, room, keep)}`
    parts.push(part)
    left -= part.length + 1
  }
  add('Session title:', title, 200, 'start')
  add('Latest messages from the user, oldest first:', owner.join('\n'), Math.floor(budgetChars * 0.3), 'end')
  add('Task list:', tasks, Math.floor(budgetChars * 0.2), 'start')
  add('Project briefing kept by the session:', board, Math.floor(budgetChars * 0.5), 'start')
  add('Summary of older turns:', history, left, 'start')
  return parts.join('\n')
}

/** Build the short session summary. */
function summarize(events: readonly SessionEvent[]): string {
  let turns = 0
  let userMessages = 0
  let assistantMessages = 0
  let toolCalls = 0
  let lastUser = ''
  let lastAssistant = ''
  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        turns += 1
        break
      case 'user/message':
        // Injected reminders and results are not what the person said.
        if (!fromOwner(event.data.source)) break
        userMessages += 1
        lastUser = textOf(event.data.content)
        break
      case 'assistant/message':
        assistantMessages += 1
        lastAssistant = textOf(event.data.message.content)
        break
      case 'tool/call':
        toolCalls += 1
        break
      default:
        break
    }
  }
  const lines = [
    `Session summary: ${String(events.length)} events, ${String(turns)} turns, ${String(userMessages)} user messages, ${String(assistantMessages)} assistant messages, ${String(toolCalls)} tool calls.`,
  ]
  if (lastUser.trim() !== '') lines.push(`Last user message: ${oneLine(lastUser, MAX_LINE_CHARS)}`)
  if (lastAssistant.trim() !== '') lines.push(`Last assistant message: ${oneLine(lastAssistant, MAX_LINE_CHARS)}`)
  return lines.join('\n')
}

/** Render one event as a recent-activity line, or undefined when it adds no value. */
function activityLine(event: SessionEvent): string | undefined {
  switch (event.type) {
    case 'user/message': {
      const text = oneLine(textOf(event.data.content), MAX_LINE_CHARS)
      return text === '' ? undefined : `[${String(event.seq)}] user: ${text}`
    }
    case 'assistant/message': {
      const text = oneLine(textOf(event.data.message.content), MAX_LINE_CHARS)
      return text === '' ? undefined : `[${String(event.seq)}] assistant: ${text}`
    }
    case 'tool/call':
      return `[${String(event.seq)}] tool call ${event.data.name}(${oneLine(event.data.arguments, MAX_ARG_CHARS)})`
    case 'tool/result': {
      const text = oneLine(textOf(event.data.message.content), MAX_LINE_CHARS)
      return `[${String(event.seq)}] tool result ${event.data.message.source.callId}: ${text}`
    }
    case 'turn/start':
      return `[${String(event.seq)}] turn ${String(event.data.turn)} start`
    case 'turn/end':
      return `[${String(event.seq)}] turn ${String(event.data.turn)} end (${event.data.reason.kind})`
    default: {
      const data = event.data as unknown
      if (data !== null && typeof data === 'object') {
        const summary = (data as { summary?: unknown }).summary
        if (typeof summary === 'string' && summary.trim() !== '') {
          return `[${String(event.seq)}] ${event.type}: ${oneLine(summary, MAX_LINE_CHARS)}`
        }
      }
      return undefined
    }
  }
}

/** Build recent activity newest-last within a character budget. */
function recentActivity(events: readonly SessionEvent[], budgetChars: number, maxLines: number): string {
  const lines: string[] = []
  let used = 0
  for (let index = events.length - 1; index >= 0 && lines.length < maxLines; index -= 1) {
    const event = events[index]
    if (event === undefined) continue
    const line = activityLine(event)
    if (line === undefined) continue
    if (used + line.length + 1 > budgetChars && lines.length > 0) break
    lines.push(line)
    used += line.length + 1
  }
  lines.reverse()
  return lines.join('\n')
}

/** Fixed system prompt for the side-chat agent. */
export const SIDE_CHAT_SYSTEM_PROMPT = [
  'You answer a side question about an ongoing session.',
  'You are read-only: you may read, list, and search files in the session workspace, search and read the session log, and list sub-agents.',
  'You have no shell, no write tools, no messaging, and no approvals.',
  'Use the session log tools when the summary and recent activity do not contain the answer.',
  'The project briefing and the summary of older turns can be out of date; recent activity wins when they disagree.',
  'Check with your tools before answering when the question needs a detail that is missing or only hinted at, such as a file, a result, or an earlier decision.',
  'Answer the question first, in plain words and with concrete facts: what is done, what is in progress, and what is open.',
  'Do not cite event numbers; the person cannot see them. Say so plainly when you could not find something.',
  'Be concise and do not invent facts that are not in the session or workspace.',
].join('\n')

/**
 * Build the side-chat context from a session's events.
 * @param input - events, question, workspace, and sizing controls.
 * @returns system/user prompts, as-of marker, running calls, summary, and recent activity.
 */
export function buildSideChatContext(input: BuildSideChatContextInput): SideChatContext {
  const { events } = input
  const question = redactSecrets(input.question)
  const last = events.at(-1)
  const asOfSeq = last === undefined ? -1 : last.seq
  const asOf = last === undefined ? Date.now() : last.time
  const running = runningToolCalls(events)
  const tokens = input.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS
  const totalChars = Math.max(
    MIN_CONTEXT_CHARS,
    Math.min(MAX_CONTEXT_CHARS, Math.floor(tokens * CHARS_PER_TOKEN * CONTEXT_SHARE)),
  )
  const standing = standingContext(events, Math.floor(totalChars * STANDING_SHARE))
  const summary = redactSecrets([summarize(events), ...standing === '' ? [] : [standing]].join('\n'))
  const runningText = running.length === 0
    ? '(none)'
    : running.map(call => `- ${call.name}(${oneLine(call.arguments, MAX_ARG_CHARS)})`).join('\n')
  const overhead = summary.length + runningText.length + question.length + 600
  const recentBudget = Math.max(500, totalChars - overhead)
  const recent = redactSecrets(recentActivity(events, recentBudget, input.maxRecentLines ?? 40))
  const workspace = redactSecrets(input.workspace ?? '(none)')
  // Every part is redacted on its own, so a pattern can never swallow the question.
  const user = [
    `Session workspace: ${workspace}`,
    `Answer based on the session log up to event seq ${String(asOfSeq)} (${new Date(asOf).toISOString()}).`,
    '',
    '## Session summary',
    summary,
    '',
    '## Currently running tool calls',
    runningText,
    '',
    '## Recent activity',
    recent === '' ? '(no recent activity)' : recent,
    '',
    '## Question',
    question,
  ].join('\n')
  return {
    system: SIDE_CHAT_SYSTEM_PROMPT,
    user,
    question,
    asOfSeq,
    asOf,
    running,
    summary,
    recent,
  }
}
