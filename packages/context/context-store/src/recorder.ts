/**
 * Deterministic ledger recorder: pure parsers for git output, file-touch tool
 * calls, test runs and error→fix pairs, plus an apply function that writes
 * ledger rows and returns the matching `context/ledger` events for replay.
 * @module @deepseek-ai/dsh-context-store/recorder
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContextLedgerEventData } from './events.ts'
import type { ContextStore } from './store.ts'
import type { JsonObject, LedgerEntry, LedgerKind, LedgerSource, SearchDocument } from './types.ts'

/** Tool names whose calls touch files. */
const FILE_TOUCH_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'str_replace_editor',
  'notebook_edit', 'write_file', 'edit_file', 'create_file',
])

/** One parsed git commit. */
export interface ParsedGitCommit {
  /** Commit SHA as printed (short or full). */
  readonly sha: string
  /** Branch name when the output named one. */
  readonly branch?: string
  /** First line of the commit message. */
  readonly subject: string
  /** Files named by diff headers or create/delete/rename records. */
  readonly files: readonly string[]
}

/** One parsed test run. */
export interface ParsedTestRun {
  /** Command that ran the tests. */
  readonly command: string
  /** Overall status derived from the output and tool error flag. */
  readonly status: 'pass' | 'fail'
  /** Passed test count when the output reported one. */
  readonly passed?: number
  /** Failed test count when the output reported one. */
  readonly failed?: number
  /** One-line summary for the ledger row. */
  readonly summary: string
}

/** One ledger row derived by the recorder. */
export interface RecorderRow {
  readonly id: string
  readonly kind: LedgerKind
  readonly subject?: string
  readonly data: JsonObject
  readonly seqs: readonly number[]
  readonly createdAt: string
  readonly source: LedgerSource
  readonly actor: string
}

/** Recorder identity for one session. */
export interface RecorderTarget {
  readonly projectId: string
  readonly sessionId: string
}

/** Parse raw tool arguments, returning an empty object on malformed JSON. */
export function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/** Concatenate text blocks from a model-facing content array. */
export function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

interface ToolCallShape {
  readonly turn: number
  readonly step: number
  readonly callId: string
  readonly name: string
  readonly arguments: string
}

interface ToolResultShape {
  readonly turn: number
  readonly step: number
  readonly callId: string
  readonly isError: boolean
  readonly text: string
}

function asToolCall(event: SessionEvent): ToolCallShape | undefined {
  if (event.type !== 'tool/call') return undefined
  const data = event.data as { turn?: number; step?: number; callId?: string; name?: string; arguments?: string }
  if (typeof data.callId !== 'string' || typeof data.name !== 'string') return undefined
  return {
    turn: data.turn ?? 0,
    step: data.step ?? 0,
    callId: data.callId,
    name: data.name,
    arguments: data.arguments ?? '',
  }
}

function asToolResult(event: SessionEvent): ToolResultShape | undefined {
  if (event.type !== 'tool/result') return undefined
  const data = event.data as {
    turn?: number
    step?: number
    message?: { toolCallId?: string; content?: unknown; isError?: boolean }
  }
  const callId = data.message?.toolCallId
  if (typeof callId !== 'string') return undefined
  return {
    turn: data.turn ?? 0,
    step: data.step ?? 0,
    callId,
    isError: data.message?.isError === true,
    text: textOfContent(data.message?.content),
  }
}

function iso(time: number): string {
  return new Date(time).toISOString()
}

function gitFileFromDiff(line: string): string | undefined {
  const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line)
  if (match === null) return undefined
  return match[2] ?? match[1]
}

/**
 * Parse commits printed by `git commit`, `git log` (including `--oneline`) and
 * `git show`. The parser is deliberately output-shape based: it does not
 * require the originating command and therefore also works on replayed logs.
 * @param text - one tool result's text.
 * @param hint - `log` admits a pure oneline listing; defaults to `auto`.
 * @returns distinct commits in output order.
 */
export function parseGitCommitsFromOutput(text: string, hint: 'auto' | 'log' = 'auto'): ParsedGitCommit[] {
  const lines = text.split(/\r?\n/u)
  const commits: ParsedGitCommit[] = []
  const seen = new Set<string>()
  const push = (commit: ParsedGitCommit): void => {
    const key = `${commit.sha.toLowerCase()}\u0000${commit.subject}`
    if (seen.has(key)) return
    seen.add(key)
    commits.push(commit)
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const bracket = /^\[([^\]\s]+)[\s]+([0-9a-f]{7,40})\]\s+(.+)$/u.exec(line)
    if (bracket !== null && bracket[1] !== undefined && bracket[2] !== undefined && bracket[3] !== undefined) {
      const files = new Set<string>()
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const inner = lines[cursor] ?? ''
        if (/^\[/u.test(inner)) break
        const mode = /^\s*(?:create|delete) mode \d+ (.+)$/u.exec(inner)
        if (mode !== null && mode[1] !== undefined) files.add(mode[1].trim())
        const rename = /^\s*rename (?:from|to) (.+?)(?: \(.*\))?$/u.exec(inner)
        if (rename !== null && rename[1] !== undefined) files.add(rename[1].trim())
      }
      push({ sha: bracket[2], branch: bracket[1], subject: bracket[3].trim(), files: [...files] })
    }
  }
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined) break
    const header = /^commit ([0-9a-f]{7,40})\s*$/u.exec(line)
    if (header === null || header[1] === undefined) {
      index += 1
      continue
    }
    const sha = header[1]
    let subject = ''
    const files = new Set<string>()
    let cursor = index + 1
    for (; cursor < lines.length; cursor += 1) {
      const inner = lines[cursor] ?? ''
      if (/^commit [0-9a-f]{7,40}\s*$/u.test(inner)) break
      if (subject === '' && inner.startsWith('    ') && inner.trim().length > 0) {
        const trimmed = inner.trim()
        if (!trimmed.startsWith('Co-authored-by:')) subject = trimmed
      }
      const diff = gitFileFromDiff(inner)
      if (diff !== undefined) files.add(diff)
      const mode = /^(?:create|delete) mode \d+ (.+)$/u.exec(inner)
      if (mode !== null && mode[1] !== undefined) files.add(mode[1])
      const rename = /^rename (?:from|to) (.+?)(?: \(.*\))?$/u.exec(inner)
      if (rename !== null && rename[1] !== undefined) files.add(rename[1])
    }
    push({ sha, subject: subject.length > 0 ? subject : `commit ${sha}`, files: [...files] })
    index = cursor
  }
  const nonEmpty = lines.filter(line => line.trim().length > 0)
  const onelineMatches = nonEmpty.map(line => /^([0-9a-f]{7,40}) (.+)$/u.exec(line))
  const allOneline = onelineMatches.length > 0 && onelineMatches.every(match => match !== null)
  if (hint === 'log' || allOneline) {
    for (const match of onelineMatches) {
      if (match === null || match[1] === undefined || match[2] === undefined) continue
      push({ sha: match[1], subject: match[2].trim(), files: [] })
    }
  }
  return commits
}

/**
 * Extract a subject from a `git commit` command's own arguments, for commits
 * whose result text is unavailable (heredoc `-F -` or `-m`).
 * @param command - shell command text.
 * @returns the first message line, or undefined when none was found.
 */
export function parseGitCommitSubjectFromCommand(command: string): string | undefined {
  const message = /-m\s+"((?:[^"\\]|\\.)*)"/u.exec(command)?.[1]
    ?? /-m\s+'([^']*)'/u.exec(command)?.[1]
  if (message !== undefined) {
    return message.split(/\r?\n/u)[0]?.trim()
  }
  const heredoc = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[\s\S]*?\n([\s\S]*?)\n\1\s*$/u.exec(command)
  if (heredoc !== null && heredoc[2] !== undefined) {
    return heredoc[2].split(/\r?\n/u).find(line => line.trim().length > 0)?.trim()
  }
  return undefined
}

/** Extract file paths touched by one write/edit tool call. */
export function parseFileTouchesFromToolCall(name: string, args: Record<string, unknown>): string[] {
  if (!FILE_TOUCH_TOOLS.has(name)) return []
  const files = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) files.add(value)
  }
  add(args.file_path)
  add(args.filePath)
  add(args.path)
  add(args.file)
  for (const key of ['files', 'file_paths', 'filePaths']) {
    const value = args[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') add(item)
        else if (item !== null && typeof item === 'object') add((item as { path?: unknown; file_path?: unknown }).path ?? (item as { file_path?: unknown }).file_path)
      }
    }
  }
  const edits = args.edits
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (edit !== null && typeof edit === 'object') add((edit as { file_path?: unknown; path?: unknown }).file_path ?? (edit as { path?: unknown }).path)
    }
  }
  const patch = args.patch ?? args.input
  if (typeof patch === 'string') {
    for (const match of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)) {
      if (match[1] !== undefined) add(match[1].trim())
    }
  }
  return [...files]
}

const TEST_COMMAND = new RegExp(
  '\\b(?:vitest|jest|pytest|py\\.test|go test|cargo test|ctest|dotnet test|'
  + 'mvn(?:w)? test|gradlew? test|pnpm (?:run )?test|npm (?:run )?test|yarn test|bun test)\\b',
  'u',
)

function firstCount(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text)
  if (match === null || match[1] === undefined) return undefined
  return Number(match[1])
}

/**
 * Parse a test-run tool result when the command is a recognised runner.
 * @param command - shell command that produced the output.
 * @param output - tool result text.
 * @param isError - the tool result error flag.
 * @returns a parsed run, or undefined when the command is not a test run.
 */
export function parseTestRun(command: string, output: string, isError = false): ParsedTestRun | undefined {
  if (!TEST_COMMAND.test(command)) return undefined
  const passed = firstCount(output, /(?:^|\s)(\d+) passed\b/mu)
    ?? firstCount(output, /Tests:\s+(\d+) passed/mu)
  const failed = firstCount(output, /(?:^|\s)(\d+) failed\b/mu)
    ?? firstCount(output, /Tests:\s+(?:\d+ failed,\s*)?(\d+) failed/mu)
    ?? firstCount(output, /(?:^|\s)(\d+) errors?\b/mu)
  const hardFail = isError || (failed !== undefined && failed > 0)
    || /(?:^|\n)(?:FAIL|FAILED|ERROR)\b/mu.test(output)
  const status: 'pass' | 'fail' = hardFail ? 'fail' : 'pass'
  const parts: string[] = []
  if (passed !== undefined) parts.push(`${passed} passed`)
  if (failed !== undefined) parts.push(`${failed} failed`)
  return {
    command,
    status,
    ...passed === undefined ? {} : { passed },
    ...failed === undefined ? {} : { failed },
    summary: parts.length > 0 ? parts.join(', ') : status,
  }
}

/** Extract the error text of a failed result, bounded for durability. */
function errorText(result: ToolResultShape): string {
  const text = result.text.trim()
  if (text.length > 0) return text.slice(0, 1000)
  return 'tool reported an error with no output'
}

/**
 * Derive deterministic ledger rows from a session event stream.
 * @param events - ordered session events.
 * @param target - project and session identity.
 * @returns rows in stable id order.
 */
export function deriveRecorderRows(
  events: Iterable<SessionEvent>,
  target: RecorderTarget,
): RecorderRow[] {
  const rows = new Map<string, RecorderRow>()
  const calls = new Map<string, ToolCallShape>()
  const touches = new Map<number, { files: Set<string>; time: number; seqs: Set<number> }>()
  const pending = new Map<string, { error: string; seq: number; time: number; tool: string }>()
  for (const event of events) {
    const call = asToolCall(event)
    if (call !== undefined) {
      calls.set(call.callId, call)
      const args = parseToolArguments(call.arguments)
      const files = parseFileTouchesFromToolCall(call.name, args)
      if (files.length > 0) {
        const bucket = touches.get(call.turn) ?? { files: new Set<string>(), time: event.time, seqs: new Set<number>() }
        for (const file of files) bucket.files.add(file)
        bucket.time = event.time
        bucket.seqs.add(event.seq)
        touches.set(call.turn, bucket)
      }
      if (call.name === 'bash' || call.name === 'shell' || call.name === 'pwsh') {
        const command = typeof args.command === 'string' ? args.command : ''
        if (/\bgit commit\b/u.test(command)) {
          const subject = parseGitCommitSubjectFromCommand(command)
          if (subject !== undefined) {
            const id = `change:command:${target.sessionId}:${call.callId}`
            rows.set(id, {
              id,
              kind: 'change',
              subject,
              data: { what: subject, command: command.slice(0, 500) },
              seqs: [event.seq],
              createdAt: iso(event.time),
              source: 'recorder',
              actor: 'recorder',
            })
          }
        }
      }
      continue
    }
    const result = asToolResult(event)
    if (result === undefined) continue
    const callInfo = calls.get(result.callId)
    const command = callInfo === undefined ? '' : String(parseToolArguments(callInfo.arguments).command ?? '')
    const commits = parseGitCommitsFromOutput(result.text, /\bgit log\b/u.test(command) ? 'log' : 'auto')
    for (const commit of commits) {
      const id = `change:commit:${commit.sha.toLowerCase()}`
      const existing = rows.get(id)
      const files = new Set<string>(existing !== undefined && Array.isArray(existing.data.files)
        ? existing.data.files.filter((file): file is string => typeof file === 'string')
        : [])
      for (const file of commit.files) files.add(file)
      rows.set(id, {
        id,
        kind: 'change',
        subject: commit.subject,
        data: {
          what: commit.subject,
          commit: commit.sha,
          ...commit.branch === undefined ? {} : { branch: commit.branch },
          files: [...files],
        },
        seqs: [...new Set([...(existing?.seqs ?? []), event.seq])],
        createdAt: existing?.createdAt ?? iso(event.time),
        source: 'recorder',
        actor: 'recorder',
      })
    }
    const test = parseTestRun(command, result.text, result.isError)
    if (test !== undefined) {
      const id = `change:test:${target.sessionId}:${event.seq}`
      rows.set(id, {
        id,
        kind: 'change',
        subject: `tests: ${test.summary}`,
        data: {
          what: 'test run',
          tests: {
            command: test.command.slice(0, 500),
            status: test.status,
            ...test.passed === undefined ? {} : { passed: test.passed },
            ...test.failed === undefined ? {} : { failed: test.failed },
          },
        },
        seqs: [event.seq],
        createdAt: iso(event.time),
        source: 'recorder',
        actor: 'recorder',
      })
    }
    const key = `${result.turn}:${callInfo?.name ?? result.callId}`
    if (result.isError) {
      if (!pending.has(key)) {
        pending.set(key, {
          error: errorText(result),
          seq: event.seq,
          time: event.time,
          tool: callInfo?.name ?? 'tool',
        })
      }
      continue
    }
    const open = pending.get(key)
    if (open !== undefined) {
      pending.delete(key)
      const id = `fix:${target.sessionId}:${open.seq}`
      rows.set(id, {
        id,
        kind: 'fix',
        subject: `fixed ${open.tool} error`,
        data: {
          error: open.error,
          fix: result.text.trim().slice(0, 1000),
          tool: open.tool,
          turn: result.turn,
          resolved: true,
        },
        seqs: [open.seq, event.seq],
        createdAt: iso(open.time),
        source: 'recorder',
        actor: 'recorder',
      })
    }
  }
  for (const [turn, bucket] of touches) {
    const id = `change:files:${target.sessionId}:${turn}`
    rows.set(id, {
      id,
      kind: 'change',
      subject: `file touches in turn ${turn}`,
      data: { what: 'file touches', turn, files: [...bucket.files].sort() },
      seqs: [...bucket.seqs].sort((left, right) => left - right),
      createdAt: iso(bucket.time),
      source: 'recorder',
      actor: 'recorder',
    })
  }
  for (const open of pending.values()) {
    const id = `fix:${target.sessionId}:${open.seq}`
    rows.set(id, {
      id,
      kind: 'fix',
      subject: `unresolved ${open.tool} error`,
      data: { error: open.error, tool: open.tool, resolved: false },
      seqs: [open.seq],
      createdAt: iso(open.time),
      source: 'recorder',
      actor: 'recorder',
    })
  }
  return [...rows.values()].sort((left, right) => left.id.localeCompare(right.id))
}

/** Convert one recorder row to a durable ledger entry. */
export function recorderRowToEntry(row: RecorderRow, target: RecorderTarget): LedgerEntry {
  return {
    id: row.id,
    kind: row.kind,
    projectId: target.projectId,
    sessionId: target.sessionId,
    createdAt: row.createdAt,
    seqs: row.seqs,
    source: row.source,
    actor: row.actor,
    status: 'active',
    supersedes: [],
    ...row.subject === undefined ? {} : { subject: row.subject },
    data: row.data,
  }
}

/** Result of applying recorder rows to a store. */
export interface RecordResult {
  /** Rows written to the ledger. */
  readonly rows: readonly RecorderRow[]
  /** Matching `context/ledger` events, ready to append to the session log. */
  readonly events: readonly ContextLedgerEventData[]
}

/**
 * Derive rows from session events and write them to the project store.
 * @param store - open project store for the session.
 * @param events - ordered session events.
 * @param target - project and session identity.
 * @returns the written rows and their replayable event payloads.
 */
export async function recordSessionEvents(
  store: ContextStore,
  events: Iterable<SessionEvent>,
  target: RecorderTarget,
): Promise<RecordResult> {
  const rows = deriveRecorderRows(events, target)
  const payloads: ContextLedgerEventData[] = []
  for (const row of rows) {
    const entry = recorderRowToEntry(row, target)
    await store.insertLedgerEntry(entry)
    payloads.push({ entry })
  }
  return { rows, events: payloads }
}

/** Error-shaped line used to index trace/error text. */
const ERROR_LINE = /(?:\bError\b|\bException\b|^error:|Traceback|ERR_|SQLITE_|exit code [1-9]|\bFAILED\b)/u

/**
 * Build FTS documents for user messages and error trace lines in one session.
 * Reports and board/ledger/compartment documents are indexed by their writer.
 * @param events - ordered session events.
 * @param target - project and session identity.
 * @returns documents ready for {@link ContextStore.upsertSearchDocument}.
 */
export function collectSearchDocuments(
  events: Iterable<SessionEvent>,
  target: RecorderTarget,
): SearchDocument[] {
  const documents = new Map<string, SearchDocument>()
  for (const event of events) {
    if (event.type === 'user/message') {
      const text = textOfContent((event.data as { content?: unknown }).content)
      if (text.length > 0) {
        documents.set(`user:${event.seq}`, {
          source: 'user-message', sourceId: `user:${event.seq}`,
          projectId: target.projectId, sessionId: target.sessionId,
          text,
        })
      }
      continue
    }
    if (event.type === 'tool/result') {
      const result = asToolResult(event)
      if (result === undefined || result.text.length === 0) continue
      const lines = result.text.split(/\r?\n/u).filter(line => ERROR_LINE.test(line)).slice(0, 40)
      if (lines.length === 0) continue
      documents.set(`trace:${event.seq}`, {
        source: 'trace', sourceId: `trace:${event.seq}`,
        projectId: target.projectId, sessionId: target.sessionId,
        text: lines.join('\n'),
      })
      continue
    }
    if (event.type === 'assistant/message') {
      const content = (event.data as { message?: { content?: unknown } }).message?.content
      if (Array.isArray(content) && content.some(block => (
        block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call'
      ))) continue
      const text = textOfContent(content)
      if (text.length > 0) {
        documents.set(`report:${event.seq}`, {
          source: 'report', sourceId: `report:${event.seq}`,
          projectId: target.projectId, sessionId: target.sessionId,
          text,
        })
      }
    }
  }
  return [...documents.values()]
}
