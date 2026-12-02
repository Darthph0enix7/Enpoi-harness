/**
 * Pure W7 projection helpers: correlate one accepted prompt to its turn and
 * extract the final assistant content, present cards, routes and hop count
 * from already-committed Session events.
 *
 * The newest assistant line is never used. The caller passes the turn that the
 * prompt disposition says consumed the prompt; later prompts, queued/steered
 * turns and child settlement records cannot displace it.
 *
 * @module @deepseek-ai/dsh-api-peer/result
 */

import type { PeerFoldEvent } from './latch.ts'
import type { PeerResultTurnUsage, PeerTerminalOutcome, PeerTurnTerminal } from './types.ts'
import { deriveTurnTokenUsage } from '@deepseek-ai/dsh-token-meter/client'

/** The last assistant message of the correlated turn. */
export interface ResultFinalResponse {
  readonly turn: number
  readonly seq: number
  readonly time: number
  readonly messageId?: string
  readonly content: readonly unknown[]
  readonly text: string
  readonly source?: { readonly provider?: string, readonly model?: string, readonly chain?: string }
}

/** One present card file correlated to the turn. */
export interface ResultPresentedFile {
  readonly seq: number
  readonly turn: number
  readonly callId?: string
  readonly path: string
  readonly description?: string
}

/** Route/hop observations for the correlated turn. */
export interface ResultTurnMetrics {
  readonly routes: readonly string[]
  readonly ran?: { readonly provider: string, readonly model: string, readonly chain?: string }
  readonly hopCount: number
  readonly observed: boolean
}

/** Terminal classification used by the W7 manifest. */
export interface ResultTerminalClassification {
  readonly status: 'completed' | 'blocked' | 'failed' | 'cancelled'
  readonly blocked?: { readonly reason: string, readonly evidence?: Record<string, unknown> }
  readonly failure?: { readonly code: string, readonly message: string, readonly provider?: string, readonly model?: string }
  readonly cancelReason?: { readonly reason: string, readonly evidence?: Record<string, unknown> }
}

/** Short, separately labelled spoken summary. */
export function summarizeResultText(text: string, max = 240): { summary: string, truncated: boolean } {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  if (collapsed === '') return { summary: '', truncated: false }
  const points = [...collapsed]
  if (points.length <= max) return { summary: collapsed, truncated: false }
  return { summary: `${points.slice(0, max - 3).join('')}...`, truncated: true }
}

/** Extract the final assistant message of exactly `turn`. */
export function finalAssistantOf(events: readonly PeerFoldEvent[], turn: number): ResultFinalResponse | undefined {
  let chosen: ResultFinalResponse | undefined
  let fallback: ResultFinalResponse | undefined
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    const data = record(event.data)
    if (number(data?.turn) !== turn) continue
    const message = record(data?.message)
    const content = Array.isArray(message?.content) ? message.content : undefined
    if (content === undefined) continue
    const sourceRecord = record(message?.source)
    const source = sourceRecord === undefined
      ? undefined
      : {
        ...(typeof sourceRecord.provider === 'string' ? { provider: sourceRecord.provider } : {}),
        ...(typeof sourceRecord.model === 'string' ? { model: sourceRecord.model } : {}),
        ...(typeof sourceRecord.chain === 'string' ? { chain: sourceRecord.chain } : {}),
      }
    const text = content.map(block => {
      const value = record(block)
      return value?.type === 'text' && typeof value.text === 'string' ? value.text : ''
    }).join('\n')
    const response: ResultFinalResponse = {
      turn,
      seq: event.seq,
      time: event.time,
      ...(typeof message?.id === 'string' ? { messageId: message.id } : {}),
      content,
      text,
      ...(source === undefined ? {} : { source }),
    }
    fallback = response
    if (text.trim() !== '') chosen = response
  }
  return chosen ?? fallback
}

/** Present card files committed in exactly `turn`. */
export function presentedFilesOf(events: readonly PeerFoldEvent[], turn: number): ResultPresentedFile[] {
  const files: ResultPresentedFile[] = []
  for (const event of events) {
    if (event.type !== 'deliverables/presented') continue
    const data = record(event.data)
    if (number(data?.turn) !== turn) continue
    const callId = typeof data?.callId === 'string' ? data.callId : undefined
    for (const entry of Array.isArray(data?.files) ? data.files : []) {
      const file = record(entry)
      if (typeof file?.path !== 'string' || file.path.trim() === '') continue
      files.push({
        seq: event.seq,
        turn,
        ...(callId === undefined ? {} : { callId }),
        path: file.path,
        ...(typeof file.description === 'string' ? { description: file.description } : {}),
      })
    }
  }
  return files
}

/** Routes and hop count observed inside exactly `turn`. */
export function turnMetricsOf(events: readonly PeerFoldEvent[], turn: number): ResultTurnMetrics {
  let open = false
  let hops = 0
  const routes = new Set<string>()
  let ran: ResultTurnMetrics['ran']
  for (const event of events) {
    const data = record(event.data)
    if (event.type === 'turn/start' && number(data?.turn) === turn) { open = true; continue }
    if (event.type === 'turn/end' && number(data?.turn) === turn) { open = false; continue }
    if (!open) continue
    if (event.type === 'llm/attempt-failed') hops += 1
    if (event.type !== 'assistant/message') continue
    const message = record(data?.message)
    const source = record(message?.source)
    if (typeof source?.provider !== 'string' || typeof source?.model !== 'string') continue
    routes.add(`${source.provider}/${source.model}`)
    ran = {
      provider: source.provider,
      model: source.model,
      ...(typeof source.chain === 'string' ? { chain: source.chain } : {}),
    }
  }
  return {
    routes: [...routes],
    ...(ran === undefined ? {} : { ran }),
    hopCount: hops,
    observed: true,
  }
}

/** Map one derived turn terminal to the W7 manifest status. */
export function classifyTerminal(
  terminalState: PeerTerminalOutcome | undefined,
  terminal: PeerTurnTerminal | undefined,
): ResultTerminalClassification {
  const error = terminal?.error
  switch (terminalState) {
    case 'completed':
      return { status: 'completed' }
    case 'blocked':
      return {
        status: 'blocked',
        blocked: {
          reason: error?.code ?? 'turn-blocked',
          ...(error === undefined ? {} : { evidence: { message: error.message } }),
        },
      }
    case 'failed':
      return {
        status: 'failed',
        failure: {
          code: error?.code ?? 'turn-failed',
          message: error?.message ?? 'the turn failed without a provider error detail',
          ...(error?.provider === undefined ? {} : { provider: error.provider }),
          ...(error?.model === undefined ? {} : { model: error.model }),
        },
      }
    case 'budget':
      return {
        status: 'blocked',
        blocked: { reason: 'budget', evidence: { stop: 'budget', turn: terminal?.turn } },
      }
    case 'max-tokens':
      return {
        status: 'blocked',
        blocked: { reason: 'max-tokens', evidence: { turn: terminal?.turn } },
      }
    case 'aborted':
    case 'interrupted':
      return {
        status: 'cancelled',
        cancelReason: {
          reason: terminalState,
          ...(terminal === undefined ? {} : { evidence: { reason: terminal.reason, turn: terminal.turn } }),
        },
      }
    default:
      return {
        status: 'failed',
        failure: {
          code: 'turn-terminal-missing',
          message: 'the prompt has no derivable terminal turn',
        },
      }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined
}


/** Derive restart evidence for an active but disarmed goal; never guess. */
export function goalRestartState(
  goal: { readonly phase: string, readonly activation: string, readonly updatedAt?: number } | undefined,
  bindingInstanceId: string | undefined,
  hostInstanceId: string,
  goalUpdatedAt: number | undefined,
  hostBootedAt: number,
): { readonly restartObserved: boolean, readonly restarted?: true, readonly previousHostInstance?: string } {
  if (goal === undefined || goal.phase !== 'active' || goal.activation === 'armed'
    || bindingInstanceId === undefined || bindingInstanceId === hostInstanceId
    || goalUpdatedAt === undefined || goalUpdatedAt >= hostBootedAt) {
    return { restartObserved: false }
  }
  return { restartObserved: true, restarted: true, previousHostInstance: bindingInstanceId }
}


/** Derive exact token usage for one correlated turn, or an explicit reason. */
export function turnUsageOf(events: readonly PeerFoldEvent[], turn: number | undefined): PeerResultTurnUsage {
  if (turn === undefined) return { status: 'unavailable', reason: 'no-correlated-turn' }
  let start = -1
  let end = -1
  for (const [index, event] of events.entries()) {
    const data = event.data as { turn?: unknown } | undefined
    if (event.type === 'turn/start' && data?.turn === turn) { start = index; break }
  }
  if (start === -1) return { status: 'unavailable', reason: 'no-correlated-turn' }
  for (let index = start; index < events.length; index += 1) {
    const event = events[index]
    if (event === undefined) continue
    const data = event.data as { turn?: unknown } | undefined
    if (event.type === 'turn/end' && data?.turn === turn) { end = index; break }
  }
  if (end === -1) return { status: 'unavailable', reason: 'incomplete-usage-evidence' }
  const usage = deriveTurnTokenUsage(events.slice(start, end + 1) as never)
  if (usage === undefined) return { status: 'unavailable', reason: 'incomplete-usage-evidence' }
  return {
    status: 'available',
    uncachedInputTokens: usage.uncachedInputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
    ...(usage.routes === undefined ? {} : { routes: usage.routes }),
  }
}
