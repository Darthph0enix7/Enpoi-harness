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
} from '@deepseek-ai/dsh-llm'
import { SideChatError, type SideChatRoute } from './model.ts'
import type { SideChatTool } from './tools.ts'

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
  /** Fixed read-only tools. */
  readonly tools: readonly SideChatTool[]
  /** Cancellation signal. */
  readonly signal: AbortSignal
  /** Maximum model turns (tool rounds). */
  readonly maxTurns: number
  /** Output-token cap per model call. */
  readonly maxTokens: number
}

/** Result of one side-chat loop run. */
export interface SideChatLoopResult {
  /** Visible answer text. */
  readonly answer: string
  /** Provider route that answered. */
  readonly provider: string
  /** Model id that answered. */
  readonly model: string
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
    return { text, isError: false }
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true }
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
  const aborted = (): boolean => signal.aborted
  const toolSchemas = tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const messages: Message[] = [createUserMessage({
    content: [{ type: 'text', text: options.user }],
    source: { kind: 'user' },
  })]
  let lastText = ''
  for (let turn = 0; turn < options.maxTurns; turn += 1) {
    if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    const assembler = new BlockAssembler()
    const request: GenerateOptions = {
      provider: route.provider,
      model: route.model,
      ...route.chain === undefined ? {} : { chain: route.chain },
      ...route.effort === undefined ? {} : { reasoningEffort: route.effort as ReasoningEffortId },
      messages,
      system: options.system,
      tools: toolSchemas,
      maxTokens: options.maxTokens,
      signal,
    }
    try {
      for await (const chunk of ctx.llm.stream(request)) {
        assembler.push(chunk)
      }
    } catch (error) {
      if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
      throw new SideChatError('side-chat/failed', error instanceof Error ? error.message : String(error))
    }
    if (aborted()) throw new SideChatError('side-chat/stopped', 'Side chat was stopped.')
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new SideChatError('side-chat/failed', finish.failure.message)
    }
    const blocks = assembler.blocks()
    const text = blocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('')
      .trim()
    if (text !== '') lastText = text
    const calls = blocks.filter((block): block is Extract<ContentBlock, { type: 'tool-call' }> => block.type === 'tool-call')
    if (calls.length === 0) {
      if (text === '') throw new SideChatError('side-chat/failed', 'The model returned no answer.')
      return { answer: text, provider: route.provider, model: route.model }
    }
    messages.push(createAssistantMessage({
      content: blocks,
      source: { provider: route.provider, model: route.model },
    }))
    for (const call of calls) {
      const result = await executeTool(tools, call, signal)
      messages.push(createToolResultMessage({
        callId: call.id,
        content: [{ type: 'text', text: result.text }],
        isError: result.isError,
      }))
    }
  }
  if (lastText !== '') return { answer: lastText, provider: route.provider, model: route.model }
  throw new SideChatError('side-chat/limit', `Side chat exceeded ${String(options.maxTurns)} turns.`)
}
