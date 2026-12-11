/**
 * Retention classes for derived surface messages and session events (D3 §2.1).
 *
 * The classifier reads the real `SessionEvent` union, so it follows the same
 * surface rules as the live engine: a final report is the last non-empty
 * assistant text of a turn, subagent settlements carry their producer source,
 * and Keeper/board/runtime context are identified by their message source.
 *
 * @module @deepseek-ai/dsh-context-engine/classify
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionSeq as seq } from '@deepseek-ai/dsh-session'

/** D3 §2.1 retention classes. */
export type RetentionClass = 'U' | 'R' | 'S' | 'E' | 'N' | 'T' | 'K' | 'X'

/** User-message source kinds owned by the Keeper, board, or ledger. */
const KEEPER_SOURCE_KINDS = new Set([
  'enpoi-keeper',
  'compact-checkpoint',
  'enpoi-board',
  'enpoi-ledger',
  'board',
  'ledger',
])

/** User-message source kinds owned by runtime context injection. */
const RUNTIME_SOURCE_KINDS = new Set([
  'runtime-context',
  'time-context',
  'skill-catalog',
  'skill-invocation',
  'schedule',
  'approval',
  'agent-instructions',
  'session-reference',
  'subagent-request',
  'goal',
])

/** Tool names that read files. */
const READ_TOOLS = new Set([
  'read',
  'read_file',
  'view',
  'open',
  'cat',
  'fs_read',
  'read_text_file',
])

/** Tool names that write or edit files. */
const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'multi_edit',
  'apply_patch',
  'str_replace_editor',
  'write_file',
  'create_file',
])

/** Tool names that execute a command. */
const BASH_TOOLS = new Set([
  'bash',
  'shell',
  'exec',
  'run',
  'execute',
  'terminal',
  'run_command',
])

/** One classified surface node or notable event. */
export interface ClassifiedNode {
  seq: SessionSeq
  type: SessionEvent['type']
  class: RetentionClass
  /** Turn that contains the node, when known. */
  turn?: number
  /** Derived model message, when the event produces one. */
  message?: Message
}

/** Classification options. */
export interface ClassifyOptions {
  /** Seq of the final non-empty assistant text of the turn. */
  finalAssistantSeq?: SessionSeq
}

function hasText(message: Message | undefined): boolean {
  if (message === undefined) return false
  return message.content.some(block => block.type === 'text' && block.text.trim().length > 0)
}

/** Classify a user-message source kind. */
export function classifyUserSource(kind: string | undefined): RetentionClass {
  if (kind === 'subagent-settled') return 'S'
  if (kind !== undefined && KEEPER_SOURCE_KINDS.has(kind)) return 'K'
  if (kind === undefined || kind === 'user') return 'U'
  if (RUNTIME_SOURCE_KINDS.has(kind)) return 'X'
  // A user-role source we do not know is injected context, never an operator
  // directive. Keeping it out of U prevents a plugin from pinning text as a
  // user instruction by accident.
  return 'X'
}

/** Whether a tool result reports failure. */
export function isErrorResult(event: Extract<SessionEvent, { type: 'tool/result' }>): boolean {
  return event.data.error !== undefined || event.data.message.isError === true
}

/**
 * Classify one session event.
 * @returns the class, or `undefined` for a boundary/log-only event.
 */
export function classifyEvent(event: SessionEvent, options: ClassifyOptions = {}): RetentionClass | undefined {
  switch (event.type) {
    case 'user/message':
      return classifyUserSource(event.data.source.kind)
    case 'assistant/message':
      return options.finalAssistantSeq === event.seq && hasText(event.data.message) ? 'R' : 'N'
    case 'assistant/attempt':
      return 'N'
    case 'tool/call':
      return 'T'
    case 'tool/result':
      return isErrorResult(event) ? 'E' : 'T'
    case 'system/message':
    case 'developer/message':
      return 'X'
    default:
      return undefined
  }
}

/** One turn's classified events and its final report seq. */
export interface ClassifiedTurn {
  turn: number
  nodes: ClassifiedNode[]
  finalAssistantSeq?: SessionSeq
}

/** Find the seq of the last non-empty assistant text in a turn. */
export function finalAssistantSeq(events: readonly SessionEvent[]): SessionSeq | undefined {
  let found: SessionSeq | undefined
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    if (hasText(event.data.message)) found = event.seq
    else void found
  }
  return found
}

/**
 * Classify every turn in a session event stream. Events outside a turn (the
 * system head, developer messages) are returned in a leading synthetic turn 0.
 */
export function classifySessionEvents(events: readonly SessionEvent[]): ClassifiedTurn[] {
  const turns: ClassifiedTurn[] = []
  let current: SessionEvent[] = []
  let turnNumber = 0
  const flush = (): void => {
    if (current.length === 0) return
    const finalSeq = finalAssistantSeq(current)
    const nodes = current
      .map(event => classifyEvent(event, finalSeq === undefined ? {} : { finalAssistantSeq: finalSeq }))
      .flatMap((retention, index): ClassifiedNode[] => {
        if (retention === undefined) return []
        const event = current[index]
        if (event === undefined) return []
        return [{
          seq: event.seq,
          type: event.type,
          class: retention,
          ...('turn' in event.data && typeof event.data.turn === 'number' ? { turn: event.data.turn } : {}),
        }]
      })
    turns.push({
      turn: turnNumber,
      nodes,
      ...finalSeq === undefined ? {} : { finalAssistantSeq: finalSeq },
    })
    current = []
  }
  for (const event of events) {
    if (event.type === 'turn/start') {
      flush()
      turnNumber = event.data.turn
      current = [event]
      continue
    }
    current.push(event)
    if (event.type === 'turn/end') flush()
  }
  flush()
  return turns
}

/** Whether a tool name belongs to a file-reading tool. */
export function isReadTool(name: string): boolean {
  return READ_TOOLS.has(name)
}

/** Whether a tool name belongs to a file-editing tool. */
export function isEditTool(name: string): boolean {
  return EDIT_TOOLS.has(name)
}

/** Whether a tool name executes a shell command. */
export function isBashTool(name: string): boolean {
  return BASH_TOOLS.has(name)
}

/** Re-export the brand helper for callers building synthetic events. */
export { seq as asSessionSeq }
