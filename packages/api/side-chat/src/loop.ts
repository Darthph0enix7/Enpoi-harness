/**
 * Small tool loop run directly on `ctx.llm.stream` with the fixed read-only
 * tool set. It creates no Session, so nothing appears in chat lists and the
 * main session's log is never touched.
 *
 * @module @deepseek-ai/dsh-api-side-chat/loop
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type Message,
  type ReasoningEffortId,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { redactSecrets } from '@deepseek-ai/dsh-context-recall/src/redact.ts'
import { SideChatError, type SideChatRoute } from './model.ts'
import type { SideChatTool } from './tools.ts'

/** Maximum characters of one tool result handed back to the model. */
export const MAX_TOOL_RESULT_CHARS = 16_000

/** Maximum messages retained in one in-memory thread transcript. */
export const MAX_THREAD_MESSAGES = 24

/** Maximum characters retained across one in-memory thread transcript. */
export const MAX_THREAD_CHARS = 32_000

/** Clip text to a code-unit budget without stranding a high surrogate. */
function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text
  let end = Math.max(0, limit - 1)
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${text.slice(0, Math.max(0, end))}…`
}

/**
 * Drop assistant tool-call blocks whose result never entered the transcript,
 * and orphan tool results whose call is gone. Mirrors the TUI side-question
 * rule (`splitUnresolvedToolCalls`): providers reject a transcript where an
 * assistant tool call has no matching tool message, so a stopped or failed
 * turn must not poison the next ask on the same thread.
 * @param messages - prior thread messages in order.
 * @returns a transcript every provider accepts.
 */
export function sanitizeSideChatHistory(messages: readonly Message[]): Message[] {
  const answered = new Set<string>()
  const callIds = new Set<string>()
  for (const message of messages) {
    if (message.role === 'tool') answered.add(message.toolCallId)
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'tool-call') callIds.add(block.id)
      }
    }
  }
  const unresolved = new Set([...callIds].filter(id => !answered.has(id)))
  const keptCallIds = new Set([...callIds].filter(id => answered.has(id)))
  const kept: Message[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      if (keptCallIds.has(message.toolCallId)) kept.push(message)
      continue
    }
    if (message.role !== 'assistant') {
      kept.push(message)
      continue
    }
    const content = message.content.filter(block => block.type !== 'tool-call' || !unresolved.has(block.id))
    if (content.length === 0) continue
    kept.push(content.length === message.content.length ? message : { ...message, content })
  }
  return kept
}

/** Rough character size of one message for transcript budgeting. */
function messageChars(message: Message): number {
  let chars = 64
  for (const block of message.content) {
    if (block.type === 'text') chars += block.text.length
    else if (block.type === 'tool-call') chars += block.name.length + block.arguments.length
    else chars += 128
  }
  return chars
}

/**
 * Keep the newest messages of a thread transcript within message and character
 * budgets, never starting on an orphan tool result.
 * @param messages - sanitized transcript.
 * @param maxMessages - retained message count.
 * @param maxChars - retained character budget.
 * @returns the bounded transcript.
 */
export function boundSideChatHistory(
  messages: readonly Message[],
  maxMessages: number = MAX_THREAD_MESSAGES,
  maxChars: number = MAX_THREAD_CHARS,
): Message[] {
  let start = messages.length
  let used = 0
  while (start > 0 && messages.length - start < maxMessages) {
    const message = messages[start - 1]
    if (message === undefined) break
    const size = messageChars(message)
    if (used + size > maxChars && start < messages.length) break
    used += size
    start -= 1
  }
  while (start < messages.length && messages[start]?.role === 'tool') start += 1
  return messages.slice(start)
}

/** Placeholder replacing an old tool result to fit the model window. */
export const TOOL_RESULT_OMITTED = '[earlier tool result omitted to fit the model window]'

/** Rough token estimate for one string (4 characters per token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

/** Rough token estimate for one message. */
function messageTokens(message: Message): number {
  return Math.ceil(messageChars(message) / 4)
}

/** Rough token estimate for a message list. */
function totalMessageTokens(messages: readonly Message[]): number {
  let total = 0
  for (const message of messages) total += messageTokens(message)
  return total
}

/** Index of the last user message, or -1. */
function lastUserIndex(messages: readonly Message[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index
  }
  return -1
}

const QUESTION_HEADING = '\n## Question\n'

interface ParsedContextMessage {
  readonly head: string
  readonly summary: string
  readonly running: string
  readonly recent: string
  readonly question: string
}

/** Parse the built context message into its sections. */
function parseContextMessage(text: string, question: string): ParsedContextMessage | undefined {
  // Anchor on the known question: the question itself may contain the heading.
  if (!text.endsWith(`${QUESTION_HEADING}${question}`)) return undefined
  const marker = text.length - question.length - QUESTION_HEADING.length
  const prefix = text.slice(0, marker)
  const parts = prefix.split('\n\n')
  const head = parts[0] ?? ''
  const sections = new Map<string, string>()
  for (const part of parts.slice(1)) {
    const newline = part.indexOf('\n')
    const title = newline < 0 ? part : part.slice(0, newline)
    const body = newline < 0 ? '' : part.slice(newline + 1)
    sections.set(title, body)
  }
  return {
    head,
    summary: sections.get('## Session summary') ?? '',
    running: sections.get('## Currently running tool calls') ?? '',
    recent: sections.get('## Recent activity') ?? '',
    question,
  }
}

/** Rebuild the context message from its sections. */
function buildContextMessage(parsed: ParsedContextMessage, summary: string, running: string, recent: string): string {
  return [
    parsed.head,
    '',
    '## Session summary',
    summary,
    '',
    '## Currently running tool calls',
    running,
    '',
    '## Recent activity',
    recent,
    '',
    '## Question',
    parsed.question,
  ].join('\n')
}

/**
 * Shrink the built context message to a character budget while keeping the
 * question intact: recent activity shrinks first, then the summary, then the
 * running calls, then the head lines.
 */
function shrinkContextMessage(text: string, question: string, allowedChars: number): string {
  const parsed = parseContextMessage(text, question)
  if (parsed === undefined) {
    if (!text.endsWith(question)) {
      throw new SideChatError('side-chat/question-too-large', 'The question does not fit the model window.')
    }
    const prefix = text.slice(0, text.length - question.length)
    const budget = allowedChars - question.length
    if (budget < 0) throw new SideChatError('side-chat/question-too-large', 'The question does not fit the model window.')
    return `${clipText(prefix, budget)}${question}`
  }
  const questionBlock = `## Question\n${parsed.question}`
  if (questionBlock.length > allowedChars) {
    throw new SideChatError('side-chat/question-too-large', 'The question does not fit the model window.')
  }
  let summary = parsed.summary
  let running = parsed.running
  let recent = parsed.recent
  const build = (): string => buildContextMessage(parsed, summary, running, recent)
  if (build().length <= allowedChars) return build()
  const recentBudget = Math.max(0, allowedChars - buildContextMessage(parsed, summary, running, '').length)
  recent = clipText(recent, recentBudget)
  if (build().length <= allowedChars) return build()
  const summaryBudget = Math.max(0, allowedChars - buildContextMessage(parsed, '', running, recent).length)
  summary = clipText(summary, summaryBudget)
  if (build().length <= allowedChars) return build()
  const runningBudget = Math.max(0, allowedChars - buildContextMessage(parsed, summary, '', recent).length)
  running = clipText(running, runningBudget)
  if (build().length <= allowedChars) return build()
  const headBudget = Math.max(0, allowedChars - questionBlock.length - 2)
  return `${clipText(parsed.head, headBudget)}\n\n${questionBlock}`
}

/** Index of the user message carrying the current question, or -1. */
function questionMessageIndex(messages: readonly Message[], question: string): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = message.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')
    if (text.endsWith(question)) return index
  }
  return -1
}

/**
 * Fit the whole request (system, tools, messages, and output reserve) inside
 * the model window. Old tool results shrink first; then the oldest messages
 * drop in balanced groups so no assistant tool call is left unanswered; the
 * current question message shrinks its context while keeping the question
 * intact, and a question that cannot fit is a typed error.
 * @param messages - mutable transcript.
 * @param system - system prompt.
 * @param tools - tool schemas sent with this call.
 * @param windowTokens - model's effective prompt window.
 * @param maxTokens - configured output cap.
 * @param question - the current question, never dropped or clipped.
 * @returns the output-token cap to use for this call.
 */
export function fitMessagesToWindow(
  messages: Message[],
  system: string,
  tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[],
  windowTokens: number,
  maxTokens: number,
  question: string,
): number {
  const fixedTokens = estimateTokens(system) + estimateTokens(JSON.stringify(tools))
  const outputReserve = Math.max(128, Math.min(maxTokens, windowTokens - fixedTokens - 256))
  const available = Math.max(128, windowTokens - outputReserve - 256 - fixedTokens)
  if (totalMessageTokens(messages) <= available) return outputReserve
  for (let index = 0; index < messages.length; index += 1) {
    if (totalMessageTokens(messages) <= available) break
    const message = messages[index]
    if (message?.role !== 'tool') continue
    const text = message.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')
    if (text.length <= TOOL_RESULT_OMITTED.length) continue
    messages[index] = createToolResultMessage({
      callId: message.toolCallId,
      content: [{ type: 'text', text: TOOL_RESULT_OMITTED }],
      isError: message.isError === true,
    })
  }
  while (totalMessageTokens(messages) > available && messages.length > 1) {
    const protectedIndices = new Set<number>()
    const qIndex = questionMessageIndex(messages, question)
    if (qIndex >= 0) protectedIndices.add(qIndex)
    const lastUser = lastUserIndex(messages)
    if (lastUser >= 0) protectedIndices.add(lastUser)
    let dropped = false
    for (let index = 0; index < messages.length; index += 1) {
      if (protectedIndices.has(index)) continue
      const message = messages[index]
      if (message === undefined) continue
      if (message.role === 'assistant') {
        messages.splice(index, 1)
        while (messages[index]?.role === 'tool') messages.splice(index, 1)
        dropped = true
        break
      }
      messages.splice(index, 1)
      dropped = true
      break
    }
    if (!dropped) break
  }
  if (totalMessageTokens(messages) > available) {
    const index = questionMessageIndex(messages, question)
    const questionMessage = index >= 0 ? messages[index] : undefined
    if (questionMessage !== undefined && questionMessage.role === 'user') {
      const otherTokens = totalMessageTokens(messages) - messageTokens(questionMessage)
      const allowedChars = Math.max(64, (available - otherTokens) * 4)
      const text = questionMessage.content
        .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map(block => block.text)
        .join('')
      messages[index] = createUserMessage({
        content: [{ type: 'text', text: shrinkContextMessage(text, question, allowedChars) }],
        source: questionMessage.source,
      })
    }
  }
  if (totalMessageTokens(messages) > available) {
    const index = lastUserIndex(messages)
    const lastUser = index >= 0 ? messages[index] : undefined
    if (lastUser !== undefined && lastUser.role === 'user' && index !== questionMessageIndex(messages, question)) {
      const otherTokens = totalMessageTokens(messages) - messageTokens(lastUser)
      const allowedChars = Math.max(64, (available - otherTokens) * 4)
      const text = lastUser.content
        .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map(block => block.text)
        .join('')
      messages[index] = createUserMessage({
        content: [{ type: 'text', text: clipText(text, allowedChars) }],
        source: lastUser.source,
      })
    }
  }
  return outputReserve
}

/** Options for one side-chat loop run. */
export interface SideChatLoopOptions {
  /** Host context exposing `llm`. */
  readonly ctx: Context
  /** Resolved provider/model route. */
  readonly route: SideChatRoute
  /** System prompt. */
  readonly system: string
  /** User message carrying context and question. */
  readonly user: string
  /** The current question, kept intact when the request is fitted to the window. */
  readonly question: string
  /** Fixed read-only tools. */
  readonly tools: readonly SideChatTool[]
  /** Cancellation signal. */
  readonly signal: AbortSignal
  /** Maximum model turns (tool rounds). */
  readonly maxTurns: number
  /** Output-token cap per model call. */
  readonly maxTokens: number
  /** Model's effective prompt window in tokens; defaults to 8192. */
  readonly contextWindowTokens?: number
  /** Prior thread messages to replay before the new user message. */
  readonly history?: readonly Message[]
  /** Caller-owned array filled with the transcript as it grows. */
  readonly transcript?: Message[]
}

/** Result of one side-chat loop run. */
export interface SideChatLoopResult {
  /** Visible answer text. */
  readonly answer: string
  /** Provider route that answered. */
  readonly provider: string
  /** Model id that answered. */
  readonly model: string
  /** Whether the answer was cut by the model's output limit. */
  readonly truncated: boolean
}

/** Execute one tool call, turning failures into error results for the model. */
async function executeTool(
  tools: readonly SideChatTool[],
  call: Extract<ContentBlock, { type: 'tool-call' }>,
  signal: AbortSignal,
): Promise<{ readonly text: string; readonly isError: boolean }> {
  const tool = tools.find(candidate => candidate.name === call.name)
  if (tool === undefined) return { text: `Unknown tool: ${call.name}`, isError: true }
  let args: Record<string, unknown>
  try {
    const parsed: unknown = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments)
    args = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return { text: `Invalid JSON arguments for ${call.name}`, isError: true }
  }
  try {
    const text = await tool.execute(args, signal)
    return { text: clipText(redactSecrets(text), MAX_TOOL_RESULT_CHARS), isError: false }
  } catch (error) {
    return { text: clipText(redactSecrets(error instanceof Error ? error.message : String(error)), MAX_TOOL_RESULT_CHARS), isError: true }
  }
}

/**
 * Consume one provider stream while racing every next-chunk demand against the
 * abort signal. A provider that ignores its abort signal cannot hold the ask
 * or a parallel slot; the iterator is closed without waiting on it.
 */
async function consumeStream(
  stream: AsyncIterable<StreamChunk>,
  signal: AbortSignal,
  onChunk: (chunk: StreamChunk) => void,
): Promise<void> {
  const iterator = stream[Symbol.asyncIterator]()
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => { reject(new SideChatError('side-chat/stopped', 'Side chat was stopped.')) }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    while (true) {
      if (signal.aborted) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
      const next = await Promise.race([iterator.next(), aborted])
      if (next.done === true) return
      onChunk(next.value)
    }
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    try {
      const returned = iterator.return?.(undefined)
      if (returned !== undefined) void returned.catch(() => undefined)
    } catch {
      // Teardown is best effort; a provider that ignores abort may never settle.
    }
  }
}

/**
 * Run the side-chat loop until the model answers without tool calls or the
 * turn budget is exhausted.
 * @param options - route, prompts, tools, signal, and bounds.
 * @returns the answer and the route that produced it.
 * @throws {SideChatError} on cancellation, provider failure, or turn exhaustion.
 */
export async function runSideChatLoop(options: SideChatLoopOptions): Promise<SideChatLoopResult> {
  const { ctx, route, tools, signal } = options
  const windowTokens = options.contextWindowTokens ?? 8192
  const aborted = (): boolean => signal.aborted
  const toolSchemas = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const answerLinks: Array<{ provider: string; model: string }> = []
  const messages: Message[] = options.transcript ?? []
  messages.length = 0
  messages.push(...sanitizeSideChatHistory(options.history ?? []))
  messages.push(createUserMessage({
    content: [{ type: 'text', text: options.user }],
    source: { kind: 'user' },
  }))
  for (let turn = 0; turn < options.maxTurns; turn += 1) {
    if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    const assembler = new BlockAssembler()
    const callMaxTokens = fitMessagesToWindow(messages, options.system, toolSchemas, windowTokens, options.maxTokens, options.question)
    const request: GenerateOptions = {
      provider: route.provider,
      model: route.model,
      ...route.chain === undefined ? {} : { chain: route.chain },
      ...route.effort === undefined ? {} : { reasoningEffort: route.effort as ReasoningEffortId },
      messages,
      system: options.system,
      tools: toolSchemas,
      maxTokens: callMaxTokens,
      signal,
    }
    answerLinks.length = 0
    try {
      await consumeStream(ctx.llm.stream(request), signal, (chunk) => {
        if (chunk.type === 'finish' && chunk.answeringLink !== undefined) answerLinks[0] = chunk.answeringLink
        assembler.push(chunk)
      })
    } catch (error) {
      if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
      if (error instanceof SideChatError) throw error
      throw new SideChatError('side-chat/failed', error instanceof Error ? error.message : String(error))
    }
    if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new SideChatError('side-chat/failed', finish.failure.message)
    }
    const truncated = finish.kind === 'max-tokens'
    const answeredProvider = answerLinks[0]?.provider ?? route.provider
    const answeredModel = answerLinks[0]?.model ?? route.model
    const blocks = assembler.blocks()
    const text = blocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')
      .trim()
    const calls = blocks.filter((block): block is Extract<ContentBlock, { type: 'tool-call' }> => block.type === 'tool-call')
    if (calls.length === 0) {
      if (text === '') {
        throw new SideChatError(
          truncated ? 'side-chat/limit' : 'side-chat/failed',
          truncated ? 'The model hit the output limit before answering.' : 'The model returned no answer.',
        )
      }
      messages.push(createAssistantMessage({
        content: blocks,
        source: { provider: answeredProvider, model: answeredModel },
      }))
      return { answer: text, provider: answeredProvider, model: answeredModel, truncated }
    }
    messages.push(createAssistantMessage({
      content: blocks,
      source: { provider: answeredProvider, model: answeredModel },
    }))
    for (const call of calls) {
      if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
      const result = await executeTool(tools, call, signal)
      messages.push(createToolResultMessage({
        callId: call.id,
        content: [{ type: 'text', text: result.text }],
        isError: result.isError,
      }))
    }
    if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
  }
  // Turn budget exhausted: one last call without tools asks for the best answer
  // from what was found instead of returning interim text as if it were final.
  if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
  messages.push(createUserMessage({
    content: [{
      type: 'text',
      text: 'You have reached the tool-call limit. Answer the question now using what you have found, without calling tools.',
    }],
    source: { kind: 'user' },
  }))
  const finalAssembler = new BlockAssembler()
  const finalMaxTokens = fitMessagesToWindow(messages, options.system, [], windowTokens, options.maxTokens, options.question)
  const finalRequest: GenerateOptions = {
    provider: route.provider,
    model: route.model,
    ...route.chain === undefined ? {} : { chain: route.chain },
    ...route.effort === undefined ? {} : { reasoningEffort: route.effort as ReasoningEffortId },
    messages,
    system: options.system,
    tools: [],
    maxTokens: finalMaxTokens,
    signal,
  }
  answerLinks.length = 0
  try {
    await consumeStream(ctx.llm.stream(finalRequest), signal, (chunk) => {
      if (chunk.type === 'finish' && chunk.answeringLink !== undefined) answerLinks[0] = chunk.answeringLink
      finalAssembler.push(chunk)
    })
  } catch (error) {
    if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    if (error instanceof SideChatError) throw error
    throw new SideChatError('side-chat/failed', error instanceof Error ? error.message : String(error))
  }
  if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
  const finalFinish = finalAssembler.finish
  if (finalFinish.kind === 'error' || finalFinish.kind === 'aborted') {
    throw new SideChatError('side-chat/failed', finalFinish.failure.message)
  }
  const finalTruncated = finalFinish.kind === 'max-tokens'
  const finalProvider = answerLinks[0]?.provider ?? route.provider
  const finalModel = answerLinks[0]?.model ?? route.model
  const finalBlocks = finalAssembler.blocks()
  const finalText = finalBlocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim()
  if (finalText === '') {
    throw new SideChatError('side-chat/limit', `Side chat exceeded ${String(options.maxTurns)} turns without an answer.`)
  }
  messages.push(createAssistantMessage({
    content: finalBlocks,
    source: { provider: finalProvider, model: finalModel },
  }))
  return { answer: finalText, provider: finalProvider, model: finalModel, truncated: finalTruncated }
}
