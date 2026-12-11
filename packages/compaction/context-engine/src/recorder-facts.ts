/**
 * Deterministic recorder facts for fold compartments (D3 §4 M3/M4, §5).
 *
 * The facts appendix is built from the span's RAW session events, using the
 * same shapes the context-store recorder derives: commit SHAs and subjects,
 * files written/edited, test commands and results, and error→fix pairs. It is
 * attached to every compartment (deterministic and Keeper), so an identifier
 * never depends on the 600-char trace line. The appendix has its own budget and
 * ends with "+N more → ledger_get"; the ledger remains the complete source.
 *
 * @module @deepseek-ai/dsh-context-engine/recorder-facts
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** One commit seen in the raw events. */
export interface RecorderCommitFact {
  sha: string
  subject: string
  files: string[]
  seqs: number[]
}

/** One file written or edited in the span. */
export interface RecorderFileFact {
  path: string
  seqs: number[]
}

/** One test run with its command and outcome. */
export interface RecorderTestFact {
  command: string
  status: 'pass' | 'fail'
  summary: string
  seqs: number[]
}

/** One error and its later resolution, when the span contains one. */
export interface RecorderFixFact {
  error: string
  fix?: string
  resolved: boolean
  seqs: number[]
}

/** Deterministic facts for one span. */
export interface RecorderFacts {
  commits: RecorderCommitFact[]
  files: RecorderFileFact[]
  tests: RecorderTestFact[]
  fixes: RecorderFixFact[]
  /** Every seq that contributed a fact. */
  seqs: number[]
}

/** Rendered facts appendix plus its overflow pointer. */
export interface RecorderFactsAppendix {
  lines: string[]
  tokens: number
  /** Facts omitted by the budget. */
  omitted: number
  /** `+N more → ledger_get` when the budget clipped facts. */
  overflow?: string
}

const FILE_TOUCH_TOOLS = new Set([
  'write', 'edit', 'multiedit', 'multi_edit', 'apply_patch', 'str_replace_editor',
  'notebook_edit', 'write_file', 'edit_file', 'create_file',
])

const TEST_COMMAND = new RegExp(
  '\\b(?:vitest|jest|pytest|py\\.test|go test|cargo test|ctest|dotnet test|'
  + 'mvn(?:w)? test|gradlew? test|pnpm (?:run )?test|npm (?:run )?test|yarn test|bun test)\\b',
  'u',
)

interface ToolCallShape {
  turn: number
  callId: string
  name: string
  args: Record<string, unknown>
  command: string
  seq: number
}

interface ToolResultShape {
  turn: number
  callId: string
  isError: boolean
  text: string
  seq: number
}

function textOfContent(content: unknown): string {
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

function toolCall(event: SessionEvent): ToolCallShape | undefined {
  if (event.type !== 'tool/call') return undefined
  const data = event.data as { turn?: number; callId?: string; name?: string; arguments?: string }
  if (typeof data.callId !== 'string' || typeof data.name !== 'string') return undefined
  let args: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(data.arguments ?? '{}') as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
  } catch {
    args = {}
  }
  return {
    turn: data.turn ?? 0,
    callId: data.callId,
    name: data.name,
    args,
    command: typeof args['command'] === 'string' ? args['command'] : '',
    seq: Number(event.seq),
  }
}

function toolResult(event: SessionEvent): ToolResultShape | undefined {
  if (event.type !== 'tool/result') return undefined
  const data = event.data as {
    turn?: number
    message?: { toolCallId?: string; content?: unknown; isError?: boolean }
  }
  const callId = data.message?.toolCallId
  if (typeof callId !== 'string') return undefined
  return {
    turn: data.turn ?? 0,
    callId,
    isError: data.message?.isError === true,
    text: textOfContent(data.message?.content),
    seq: Number(event.seq),
  }
}

function commitFiles(lines: readonly string[], start: number): string[] {
  const files = new Set<string>()
  for (let cursor = start; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? ''
    if (/^\[/u.test(line) || /^commit [0-9a-f]{7,40}/u.test(line)) break
    const mode = /^\s*(?:create|delete) mode \d+ (.+)$/u.exec(line)
    if (mode?.[1] !== undefined) files.add(mode[1].trim())
    const rename = /^\s*rename (?:from|to) (.+?)(?: \(.*\))?$/u.exec(line)
    if (rename?.[1] !== undefined) files.add(rename[1].trim())
    const diff = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line)
    if (diff?.[2] !== undefined) files.add(diff[2])
  }
  return [...files]
}

/** Parse commits from one tool result, mirrors the recorder's output parser. */
export function parseCommitFacts(text: string, seq: number, hint: 'auto' | 'log' = 'auto'): RecorderCommitFact[] {
  const lines = text.split(/\r?\n/u)
  const facts: RecorderCommitFact[] = []
  const seen = new Set<string>()
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const bracket = /^\[([^\]\s]+)[\s]+([0-9a-f]{7,40})\]\s+(.+)$/u.exec(line)
    if (bracket?.[2] !== undefined && bracket?.[3] !== undefined) {
      const key = bracket[2].toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        facts.push({ sha: bracket[2], subject: bracket[3].trim(), files: commitFiles(lines, index + 1), seqs: [seq] })
      }
      continue
    }
    const header = /^commit ([0-9a-f]{7,40})\s*$/u.exec(line)
    if (header?.[1] === undefined) continue
    const sha = header[1]
    let subject = ''
    const files: string[] = []
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const inner = lines[cursor] ?? ''
      if (/^commit [0-9a-f]{7,40}\s*$/u.test(inner)) break
      if (subject === '' && inner.startsWith('    ') && inner.trim().length > 0) {
        const trimmed = inner.trim()
        if (!trimmed.startsWith('Co-authored-by:')) subject = trimmed
      }
      const diff = /^diff --git a\/(.+?) b\/(.+)$/u.exec(inner)
      if (diff?.[2] !== undefined) files.push(diff[2])
    }
    const key = sha.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      facts.push({ sha, subject: subject.length > 0 ? subject : `commit ${sha}`, files: [...new Set(files)], seqs: [seq] })
    }
  }
  // Pure oneline listings (`git log --oneline`) have no `commit` headers.
  const nonEmpty = lines.filter(line => line.trim().length > 0)
  const oneline = nonEmpty.map(line => /^([0-9a-f]{7,40}) (.+)$/u.exec(line))
  if (hint === 'log' || (oneline.length > 0 && oneline.every(match => match !== null))) {
    for (const match of oneline) {
      if (match?.[1] === undefined || match[2] === undefined) continue
      const key = match[1].toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      facts.push({ sha: match[1], subject: match[2].trim(), files: [], seqs: [seq] })
    }
  }
  return facts
}

function commitSubjectFromCommand(command: string): string | undefined {
  const message = /-m\s+"((?:[^"\\]|\\.)*)"/u.exec(command)?.[1]
    ?? /-m\s+'([^']*)'/u.exec(command)?.[1]
  if (message !== undefined) return message.split(/\r?\n/u)[0]?.trim()
  return undefined
}

function touchedFiles(call: ToolCallShape): string[] {
  if (!FILE_TOUCH_TOOLS.has(call.name)) return []
  const files = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) files.add(value)
  }
  add(call.args['file_path'])
  add(call.args['filePath'])
  add(call.args['path'])
  add(call.args['file'])
  for (const key of ['files', 'file_paths', 'filePaths']) {
    const value = call.args[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') add(item)
        else if (item !== null && typeof item === 'object') {
          add((item as { path?: unknown }).path ?? (item as { file_path?: unknown }).file_path)
        }
      }
    }
  }
  const patch = call.args['patch'] ?? call.args['input']
  if (typeof patch === 'string') {
    for (const match of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)) {
      if (match[1] !== undefined) add(match[1].trim())
    }
  }
  return [...files]
}

function count(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text)
  return match?.[1] === undefined ? undefined : Number(match[1])
}

function testFact(command: string, output: string, isError: boolean, seq: number): RecorderTestFact | undefined {
  if (!TEST_COMMAND.test(command)) return undefined
  const passed = count(output, /(?:^|\s)(\d+) passed\b/mu) ?? count(output, /Tests:\s+(\d+) passed/mu)
  const failed = count(output, /(?:^|\s)(\d+) failed\b/mu) ?? count(output, /(?:^|\s)(\d+) errors?\b/mu)
  const hardFail = isError || (failed !== undefined && failed > 0) || /(?:^|\n)(?:FAIL|FAILED|ERROR)\b/mu.test(output)
  const parts: string[] = []
  if (passed !== undefined) parts.push(`${String(passed)} passed`)
  if (failed !== undefined) parts.push(`${String(failed)} failed`)
  return {
    command: command.split('\n', 1)[0]?.slice(0, 160) ?? command.slice(0, 160),
    status: hardFail ? 'fail' : 'pass',
    summary: parts.length > 0 ? parts.join(', ') : hardFail ? 'fail' : 'pass',
    seqs: [seq],
  }
}

function firstLine(text: string, max = 120): string {
  return text.trim().split('\n', 1)[0]?.slice(0, max) ?? ''
}

/** Collect recorder facts from raw session events. */
export function collectRecorderFacts(events: Iterable<SessionEvent>): RecorderFacts {
  const commits = new Map<string, RecorderCommitFact>()
  const files = new Map<string, RecorderFileFact>()
  const tests: RecorderTestFact[] = []
  const fixes: RecorderFixFact[] = []
  const calls = new Map<string, ToolCallShape>()
  const pendingErrors = new Map<string, { error: string; seq: number; tool: string }>()
  const seqs = new Set<number>()
  for (const event of events) {
    const call = toolCall(event)
    if (call !== undefined) {
      calls.set(call.callId, call)
      for (const path of touchedFiles(call)) {
        const fact = files.get(path) ?? { path, seqs: [] }
        fact.seqs.push(call.seq)
        files.set(path, fact)
        seqs.add(call.seq)
      }
      if (/\bgit commit\b/u.test(call.command)) {
        const subject = commitSubjectFromCommand(call.command)
        if (subject !== undefined) {
          const id = `cmd:${call.callId}`
          if (!commits.has(id)) {
            commits.set(id, { sha: '', subject, files: [], seqs: [call.seq] })
            seqs.add(call.seq)
          }
        }
      }
      continue
    }
    const result = toolResult(event)
    if (result === undefined) continue
    const callInfo = calls.get(result.callId)
    const hint = callInfo !== undefined && /\bgit log\b/u.test(callInfo.command) ? 'log' : 'auto'
    for (const fact of parseCommitFacts(result.text, result.seq, hint)) {
      const key = fact.sha.toLowerCase()
      const existing = commits.get(key)
      if (existing === undefined) {
        commits.set(key, fact)
      } else {
        existing.seqs = [...new Set([...existing.seqs, result.seq])]
        existing.files = [...new Set([...existing.files, ...fact.files])]
        if (existing.subject.length === 0) existing.subject = fact.subject
      }
      for (const path of fact.files) {
        const file = files.get(path) ?? { path, seqs: [] }
        file.seqs.push(result.seq)
        files.set(path, file)
      }
      seqs.add(result.seq)
    }
    const test = testFact(callInfo?.command ?? '', result.text, result.isError, result.seq)
    if (test !== undefined) {
      tests.push(test)
      seqs.add(result.seq)
    }
    const key = `${String(result.turn)}:${callInfo?.name ?? result.callId}`
    if (result.isError) {
      if (!pendingErrors.has(key)) {
        pendingErrors.set(key, { error: firstLine(result.text, 160), seq: result.seq, tool: callInfo?.name ?? 'tool' })
      }
      continue
    }
    const open = pendingErrors.get(key)
    if (open !== undefined) {
      pendingErrors.delete(key)
      fixes.push({ error: open.error, fix: firstLine(result.text), resolved: true, seqs: [open.seq, result.seq] })
      seqs.add(open.seq)
      seqs.add(result.seq)
    }
  }
  for (const open of pendingErrors.values()) {
    fixes.push({ error: open.error, resolved: false, seqs: [open.seq] })
    seqs.add(open.seq)
  }
  return {
    commits: [...commits.values()],
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    tests,
    fixes,
    seqs: [...seqs].sort((a, b) => a - b),
  }
}

/** Merge facts from adjacent chunks, preserving session order. */
export function mergeRecorderFacts(list: readonly RecorderFacts[]): RecorderFacts {
  const commits = new Map<string, RecorderCommitFact>()
  const files = new Map<string, RecorderFileFact>()
  const tests: RecorderTestFact[] = []
  const fixes: RecorderFixFact[] = []
  const seqs = new Set<number>()
  for (const facts of list) {
    for (const commit of facts.commits) {
      const key = commit.sha === '' ? `cmd:${commit.subject}` : commit.sha.toLowerCase()
      const existing = commits.get(key)
      if (existing === undefined) commits.set(key, { ...commit, files: [...commit.files], seqs: [...commit.seqs] })
      else {
        existing.files = [...new Set([...existing.files, ...commit.files])]
        existing.seqs = [...new Set([...existing.seqs, ...commit.seqs])]
      }
    }
    for (const file of facts.files) {
      const existing = files.get(file.path)
      if (existing === undefined) files.set(file.path, { path: file.path, seqs: [...file.seqs] })
      else existing.seqs = [...new Set([...existing.seqs, ...file.seqs])]
    }
    tests.push(...facts.tests)
    fixes.push(...facts.fixes)
    for (const seq of facts.seqs) seqs.add(seq)
  }
  return {
    commits: [...commits.values()],
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    tests,
    fixes,
    seqs: [...seqs].sort((a, b) => a - b),
  }
}

function tokenCost(text: string): number {
  return Math.ceil(text.length / 4) + 1
}

/**
 * Render the facts appendix within its own token budget.
 *
 * Priority: commits, files, tests, fixes. The overflow line is deterministic.
 */
export function renderRecorderFacts(facts: RecorderFacts, budgetTokens = 800): RecorderFactsAppendix {
  const budget = Math.max(0, Math.floor(budgetTokens))
  const entries: string[] = []
  for (const commit of facts.commits) {
    const sha = commit.sha === '' ? 'commit' : commit.sha
    const files = commit.files.length === 0 ? '' : ` · ${commit.files.slice(0, 8).join(', ')}${commit.files.length > 8 ? ` +${String(commit.files.length - 8)}` : ''}`
    entries.push(`commit ${sha} ${commit.subject}${files}`)
  }
  for (const file of facts.files) entries.push(`file ${file.path}`)
  for (const test of facts.tests) entries.push(`test ${test.command} → ${test.status}${test.summary === test.status ? '' : ` (${test.summary})`}`)
  for (const fix of facts.fixes) {
    const tail = fix.resolved && fix.fix !== undefined ? ` → ${fix.fix}` : ' (unresolved)'
    entries.push(`fix ${fix.error}${tail}`)
  }
  const lines: string[] = []
  let used = 0
  let index = 0
  for (; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === undefined) break
    const cost = tokenCost(entry)
    if (used + cost > budget) break
    lines.push(entry)
    used += cost
  }
  const omitted = entries.length - index
  const overflow = omitted > 0 ? `+${String(omitted)} more → ledger_get` : undefined
  if (overflow !== undefined) {
    const cost = tokenCost(overflow)
    lines.push(overflow)
    used += cost
  }
  return { lines, tokens: used, omitted, ...overflow === undefined ? {} : { overflow } }
}
