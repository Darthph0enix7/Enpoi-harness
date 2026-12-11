/**
 * Deterministic per-turn trace line (D3 §2.2). No model call, no I/O: the
 * builder consumes recorded tool calls and results and renders one bounded
 * line with file, command, test, and commit facts.
 *
 * @module @deepseek-ai/dsh-context-engine/trace
 */

import type { Message } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { isBashTool, isEditTool, isReadTool } from './classify.ts'

/** Default trace bound from D3 §2.2. */
export const DEFAULT_TRACE_MAX_CHARS = 600

/** One completed tool invocation in a turn. */
export interface TraceToolCall {
  name: string
  arguments: string
  result?: {
    text: string
    isError: boolean
    exitCode?: number
  }
}

/** One error marker observed in a turn. */
export interface TraceErrorMarker {
  tool: string
  command?: string
  file?: string
  message: string
  resolved?: boolean
}

/** Input for one trace line. */
export interface TraceTurnInput {
  turn: number
  startedAt?: number
  endedAt?: number
  toolCalls?: readonly TraceToolCall[]
  errors?: readonly TraceErrorMarker[]
}

/** Parsed test-runner summary. */
export interface TestSummary {
  runner: 'vitest' | 'jest' | 'pytest' | 'go' | 'cargo' | 'tsc' | 'unknown'
  passed?: number
  failed?: number
  total?: number
  errors?: number
  text: string
}

/** Parsed git commit line. */
export interface GitCommitFact {
  sha: string
  subject: string
}

/** Options for the line builder. */
export interface TraceLineOptions {
  /** Hard character bound; overflow is deterministic. */
  maxChars?: number
  /** Maximum names shown per file list before `+N`. */
  maxListed?: number
}

function textOf(message: Message | undefined): string {
  if (message === undefined) return ''
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function readArgument(name: string, raw: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const direct = record['file_path'] ?? record['filePath'] ?? record['path'] ?? record['filename']
  if (typeof direct === 'string') return direct
  if (name === 'str_replace_editor' && typeof record['path'] === 'string') return record['path']
  return undefined
}

function commandArgument(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const command = parsed['command'] ?? parsed['cmd']
    return typeof command === 'string' ? command : undefined
  } catch {
    return undefined
  }
}

function firstLine(value: string): string {
  const [line = ''] = value.split('\n', 1)
  return line.trim()
}

function basename(path: string): string {
  return path.replaceAll('\\', '/').split('/').pop() ?? path
}

/** Render a bounded `name (a, b, +N)` list. */
export function formatList(label: string, values: readonly string[], maxListed = 3): string {
  if (values.length === 0) return ''
  const unique = [...new Set(values)]
  const shown = unique.slice(0, maxListed)
  const extra = unique.length - shown.length
  return `${label} ${unique.length} (${shown.join(', ')}${extra > 0 ? `, +${String(extra)}` : ''})`
}

/** Parse a test-runner summary from a command and its captured output. */
export function parseTestSummary(command: string, output: string): TestSummary | undefined {
  const has = (pattern: RegExp): boolean => pattern.test(command)
  if (has(/\bvitest\b/) || /Test Files\s+\d+/.test(output)) {
    const testsLine = /Tests\s+(.+)/.exec(output)?.[1] ?? ''
    const passed = numberBefore(testsLine, 'passed')
    const failed = numberBefore(testsLine, 'failed') ?? (passed === undefined ? undefined : 0)
    const total = numericInParens(testsLine)
    return { runner: 'vitest', ...counts(passed, failed, total), text: testsLine.trim() }
  }
  if (has(/\bjest\b/) || /^Tests:\s+/m.test(output)) {
    const line = /Tests:\s+(.+)/m.exec(output)?.[1] ?? ''
    return {
      runner: 'jest',
      ...counts(numberBefore(line, 'passed'), numberBefore(line, 'failed'), numberBefore(line, 'total')),
      text: line.trim(),
    }
  }
  if (has(/\bpytest\b/) || /(?:^|\n)\d+ (?:passed|failed).* in \d+\.\d+s/m.test(output)) {
    const line = /(?:^|\n)([^\n]*\d+ (?:passed|failed)[^\n]* in \d+\.\d+s)/.exec(output)?.[1] ?? ''
    const passed = numberBefore(line, 'passed')
    const failed = numberBefore(line, 'failed')
    return { runner: 'pytest', ...counts(passed, failed), text: line.trim() }
  }
  if (has(/\bgo test\b/) || /(?:^|\n)(?:ok|FAIL)\s+\S+/m.test(output)) {
    const passed = output.split('\n').filter(line => /^ok\s+\S+/.test(line)).length
    const failed = output.split('\n').filter(line => /^FAIL\s+\S+/.test(line)).length
    return { runner: 'go', ...counts(passed, failed), text: failed > 0 ? 'go test failed' : 'go test ok' }
  }
  if (has(/\bcargo test\b/) || /test result:\s+(?:ok|FAILED)/.test(output)) {
    const line = /test result:\s+(ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed/.exec(output)
    return line
      ? { runner: 'cargo', passed: Number(line[2]), failed: Number(line[3]), text: line[0] }
      : undefined
  }
  if (has(/\btsc\b/) || /error TS\d+/.test(output)) {
    const errors = (output.match(/error TS\d+/g) ?? []).length
    return { runner: 'tsc', ...errors > 0 ? { errors } : {}, text: errors > 0 ? `tsc ${String(errors)} errors` : 'tsc ok' }
  }
  return undefined
}

function numberBefore(line: string, label: string): number | undefined {
  const match = new RegExp(`(\\d+)\\s+${label}`).exec(line)
  return match === null ? undefined : Number(match[1])
}

function numericInParens(line: string): number | undefined {
  const match = /\((\d+)\)/.exec(line)
  return match === null ? undefined : Number(match[1])
}

function counts(passed?: number, failed?: number, total?: number): Pick<TestSummary, 'passed' | 'failed' | 'total'> {
  return {
    ...passed === undefined ? {} : { passed },
    ...failed === undefined ? {} : { failed },
    ...total === undefined ? {} : { total },
  }
}

/** Parse a commit SHA and subject from `git commit` or `git log` output. */
export function parseGitCommit(output: string): GitCommitFact | undefined {
  const bracket = /\[[^\]\n]+\s+([0-9a-f]{7,40})\]\s+([^\n]+)/.exec(output)
  if (bracket !== null) return { sha: bracket[1] ?? '', subject: (bracket[2] ?? '').trim() }
  const log = /(?:^|\n)commit\s+([0-9a-f]{7,40})\s*\n\s*([^\n]+)/.exec(output)
  if (log !== null) return { sha: log[1] ?? '', subject: (log[2] ?? '').trim() }
  return undefined
}

/** Format a parsed test summary deterministically. */
export function formatTestSummary(summary: TestSummary): string {
  if (summary.runner === 'tsc') return summary.text
  if (summary.failed !== undefined && summary.failed > 0) {
    return `${String(summary.failed)} failed / ${String(summary.passed ?? 0)} passed`
  }
  if (summary.passed !== undefined) return `✓${String(summary.passed)}`
  return summary.text
}

/** Pair `tool/call` events with their `tool/result` message by call id. */
export function toolCallsFromEvents(events: readonly SessionEvent[]): TraceToolCall[] {
  const pending = new Map<string, TraceToolCall>()
  const calls: TraceToolCall[] = []
  for (const event of events) {
    if (event.type === 'tool/call') {
      const call: TraceToolCall = { name: event.data.name, arguments: event.data.arguments }
      pending.set(event.data.callId, call)
      calls.push(call)
      continue
    }
    if (event.type !== 'tool/result') continue
    const call = pending.get(event.data.message.toolCallId)
    if (call === undefined) continue
    const result = event.data.message
    const meta = event.data.meta
    const exitCode = typeof meta === 'object' && meta !== null && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)['exitCode']
      : undefined
    call.result = {
      text: textOf(result),
      isError: event.data.error !== undefined || result.isError === true,
      ...typeof exitCode === 'number' ? { exitCode } : {},
    }
  }
  return calls
}

/** Build a trace input from one turn's recorded events. */
export function traceTurnFromEvents(turn: number, events: readonly SessionEvent[]): TraceTurnInput {
  const start = events.find(event => event.type === 'turn/start')
  const end = [...events].reverse().find(event => event.type === 'turn/end')
  return {
    turn,
    ...start === undefined ? {} : { startedAt: start.time },
    ...end === undefined ? {} : { endedAt: end.time },
    toolCalls: toolCallsFromEvents(events),
  }
}

function clock(timestamp: number | undefined): string | undefined {
  if (timestamp === undefined) return undefined
  const date = new Date(timestamp)
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`
}

function truncateLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  return `${line.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * Build one deterministic trace line.
 *
 * The line includes turn identity, tool count, unique read/edit files with a
 * `+N` overflow, command/test/commit facts, and unresolved error markers. The
 * final string never exceeds `maxChars`.
 */
export function buildTraceLine(input: TraceTurnInput, options: TraceLineOptions = {}): string {
  const maxChars = options.maxChars ?? DEFAULT_TRACE_MAX_CHARS
  const maxListed = options.maxListed ?? 3
  const calls = input.toolCalls ?? []
  const parts: string[] = [`turn ${String(input.turn)}`]
  const start = clock(input.startedAt)
  const end = clock(input.endedAt)
  if (start !== undefined) parts.push(end === undefined ? start : `${start}–${end}`)
  parts.push(`${String(calls.length)} ${calls.length === 1 ? 'tool' : 'tools'}`)

  const reads: string[] = []
  const edits: string[] = []
  const bash: string[] = []
  let bashCount = 0
  for (const call of calls) {
    if (isReadTool(call.name)) {
      const path = readArgument(call.name, call.arguments)
      if (path !== undefined) reads.push(basename(path))
    } else if (isEditTool(call.name)) {
      const path = readArgument(call.name, call.arguments)
      if (path !== undefined) edits.push(basename(path))
    } else if (isBashTool(call.name)) {
      bashCount += 1
      const command = commandArgument(call.arguments)
      if (command === undefined) continue
      const summary = parseTestSummary(command, call.result?.text ?? '')
      const commit = parseGitCommit(call.result?.text ?? '')
      if (summary !== undefined) {
        bash.push(shortCommand(command, summary.runner) + ` ${formatTestSummary(summary)}`)
      } else if (commit !== undefined) {
        bash.push(`git commit ${commit.sha.slice(0, 7)} "${commit.subject.slice(0, 48)}"`)
      } else {
        bash.push(shortCommand(command))
      }
    }
  }
  const readText = formatList('read', reads, maxListed)
  if (readText.length > 0) parts.push(readText)
  const editText = formatList('edit', edits, maxListed)
  if (editText.length > 0) parts.push(editText)
  if (bashCount > 0) {
    const shown = bash.slice(0, 3)
    const extra = bashCount - shown.length
    parts.push(`bash ${String(bashCount)} (${shown.join('; ')}${extra > 0 ? `; +${String(extra)}` : ''})`)
  }
  for (const error of input.errors ?? []) {
    const resolved = error.resolved === true ? ' → fixed' : ''
    parts.push(`✗ ${error.tool}${error.command === undefined ? '' : ` ${error.command}`}${resolved}`)
  }
  return truncateLine(`⟨${parts.join(' · ')}⟩`, maxChars)
}

function shortCommand(command: string, runner?: string): string {
  const line = firstLine(command)
  if (runner !== undefined) {
    const tool = /\b(vitest|jest|pytest|go test|cargo test|tsc)\b/.exec(line)?.[1]
    if (tool !== undefined) return line.replace(line.slice(0, line.indexOf(tool)), '').trim() || tool
  }
  return line.length > 60 ? `${line.slice(0, 59)}…` : line
}
