/**
 * Deterministic compartment builder (M4) and the emergency escalation ladder.
 *
 * The builder never calls a model. It keeps every user message verbatim (paste
 * rule), every trace and error line, and cuts reports to `detReportChars` with
 * a seq pointer. A deterministic appendix of files, commits, error codes and
 * test commands is always attached, so identifier coverage is guaranteed by
 * construction even when the Keeper's prose omits a path.
 *
 * @module @deepseek-ai/dsh-context-engine/deterministic
 */

import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { pasteHead } from './digest.ts'
import {
  collectSeqs,
  firstSeq,
  lastSeq,
  type FoldNode,
  type FoldTurn,
} from './fold-types.ts'
import {
  collectRecorderFacts,
  mergeRecorderFacts,
  renderRecorderFacts,
  type RecorderFacts,
} from './recorder-facts.ts'

/** Default report bound from D3 §4 M4. */
export const DEFAULT_DET_REPORT_CHARS = 800
/** Default paste bound from `context.compartments.pasteKeepChars`. */
export const DEFAULT_PASTE_KEEP_CHARS = 2_000

/** Deterministic identifiers extracted from trace and error lines. */
export interface DeterministicAppendix {
  files: string[]
  commits: string[]
  errorCodes: string[]
  testCommands: string[]
  /** Rendered appendix lines, always attached to a compartment. */
  lines: string[]
}

/** Options for the deterministic builder and its sizing estimate. */
export interface DeterministicOptions {
  pasteKeepChars?: number
  detReportChars?: number
  titleMaxChars?: number
  maxSummaryBullets?: number
  /** Separate budget for the deterministic facts appendix. */
  factsTokens?: number
  /** Pre-collected recorder facts; otherwise derived from the turns' events. */
  facts?: RecorderFacts
  /** Provider-truth scale applied by estimates (never by the built body). */
  tokenScale?: number
}

/** One report kept by a deterministic compartment. */
export interface DeterministicReport {
  seq: SessionSeq
  kind: 'R' | 'S'
  text: string
  truncated: boolean
  omittedChars: number
}

/** Body of a deterministic compartment. */
export interface DeterministicCompartmentBody {
  kind: 'deterministic'
  title: string
  dateRange: { from?: string; to?: string }
  summary: string[]
  /** User messages verbatim, subject to the paste rule. */
  directives: { seq: SessionSeq; quote: string }[]
  traces: string[]
  errors: string[]
  reports: DeterministicReport[]
  /** Recorder facts from the span's raw events (commits, files, tests, fixes). */
  facts: string[]
  factsOverflow?: string
  appendix: DeterministicAppendix
  sourceEventSeqs: SessionSeq[]
  tokens: number
}

/** One deterministic compartment produced from a span or chunk. */
export interface DeterministicCompartment {
  id: string
  title: string
  seqFrom: SessionSeq
  seqTo: SessionSeq
  seqs: readonly SessionSeq[]
  epoch: number
  tier: 'deterministic'
  deterministic: true
  depth: number
  createdAt: string
  tokens: number
  body: DeterministicCompartmentBody
}

const FILE_RE = new RegExp(
  String.raw`(?:^|\s)([\w./@-]+\.(?:[cm]?[jt]sx?|go|py|rs|java|rb|php|cs`
  + String.raw`|c|cc|cpp|h|hpp|swift|kt|json|ya?ml|toml|md|sql|sh))(?:[:]\d+)?`,
  'gmu',
)
const COMMIT_RE = /\b([0-9a-f]{7,40})\b/giu
const ERROR_CODE_RE = /\b(TS\d{4,}|E\d{3,}|ERR_[A-Z0-9_]+|[A-Z][A-Z0-9]+_[A-Z0-9_]+)\b/gu
const TEST_COMMAND_RE = /\b(?:pnpm|npm|yarn|bun|npx)?\s*(?:vitest|jest|pytest|go test|cargo test|tsc(?:\s+--noEmit)?|typecheck)\b/gu

function isHex(value: string): boolean {
  return /^[0-9a-f]+$/iu.test(value)
}

/** Extract deterministic identifiers from rendered trace/error lines. */
export function extractIdentifiers(lines: readonly string[]): {
  files: string[]
  commits: string[]
  errorCodes: string[]
  testCommands: string[]
} {
  const files = new Set<string>()
  const commits = new Set<string>()
  const errorCodes = new Set<string>()
  const testCommands = new Set<string>()
  for (const line of lines) {
    for (const match of line.matchAll(FILE_RE)) {
      const file = match[1]
      if (file !== undefined) files.add(file)
    }
    // Commits: only on lines that mention a commit or a bracketed subject.
    if (/commit|\bcherry-pick\b/iu.test(line) || /^\s*\[[^\]]+\]/u.test(line)) {
      for (const match of line.matchAll(COMMIT_RE)) {
        const sha = match[1]
        if (sha !== undefined && isHex(sha)) commits.add(sha.toLowerCase())
      }
    }
    for (const match of line.matchAll(ERROR_CODE_RE)) {
      const code = match[1]
      if (code !== undefined) errorCodes.add(code)
    }
    for (const match of line.matchAll(TEST_COMMAND_RE)) {
      const command = match[0]?.trim()
      if (command !== undefined && command.length > 0) testCommands.add(command)
    }
  }
  return {
    files: [...files].sort(),
    commits: [...commits].sort(),
    errorCodes: [...errorCodes].sort(),
    testCommands: [...testCommands].sort(),
  }
}

/** Render the always-attached deterministic appendix. */
export function buildAppendix(lines: readonly string[]): DeterministicAppendix {
  const extracted = extractIdentifiers(lines)
  const rendered: string[] = []
  if (extracted.files.length > 0) rendered.push(`files: ${extracted.files.join(', ')}`)
  if (extracted.commits.length > 0) rendered.push(`commits: ${extracted.commits.join(', ')}`)
  if (extracted.errorCodes.length > 0) rendered.push(`errors: ${extracted.errorCodes.join(', ')}`)
  if (extracted.testCommands.length > 0) rendered.push(`tests: ${extracted.testCommands.join(', ')}`)
  return { ...extracted, lines: rendered }
}

function textLines(turn: FoldTurn): string[] {
  if (turn.traceLine !== undefined && turn.traceLine.length > 0) return [turn.traceLine]
  const traced = turn.nodes.filter(node => node.kind === 'trace').map(node => node.text)
  return traced.filter(text => text.length > 0)
}

/** Render the trace lines of a span. */
export function traceLines(turns: readonly FoldTurn[]): string[] {
  const lines: string[] = []
  for (const turn of turns) for (const line of textLines(turn)) lines.push(line)
  return lines
}

function errorLines(turns: readonly FoldTurn[]): string[] {
  const lines: string[] = []
  for (const turn of turns) {
    for (const node of turn.nodes) {
      if (node.kind === 'E' && node.text.length > 0) lines.push(node.text)
    }
  }
  return lines
}

function isoDate(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10)
}

/** Date range from turn timestamps, falling back to event times. */
export function dateRangeOf(turns: readonly FoldTurn[]): { from?: string; to?: string } {
  let from: string | undefined
  let to: string | undefined
  for (const turn of turns) {
    const start = isoDate(turn.startedAt) ?? isoDate(turn.events?.[0]?.time)
    const end = isoDate(turn.endedAt) ?? isoDate(turn.events?.[turn.events.length - 1]?.time)
    if (start !== undefined && from === undefined) from = start
    if (end !== undefined) to = end
  }
  return { ...from === undefined ? {} : { from }, ...to === undefined ? {} : { to } }
}

function firstUserText(turns: readonly FoldTurn[]): string | undefined {
  for (const turn of turns) {
    for (const node of turn.nodes) {
      if (node.kind !== 'U') continue
      const line = node.text.split('\n', 1)[0]?.trim() ?? ''
      if (line.length > 0) return line
    }
  }
  return undefined
}

function truncated(text: string, maxChars: number, seq: SessionSeq): { text: string; omittedChars: number } {
  if (text.length <= maxChars) return { text, omittedChars: 0 }
  const omittedChars = text.length - maxChars
  return {
    text: `${text.slice(0, maxChars)}\n[… ${String(omittedChars)} chars omitted; ctx_expand seq ${String(seq)}]`,
    omittedChars,
  }
}

function reportNodes(turns: readonly FoldTurn[]): FoldNode[] {
  const nodes: FoldNode[] = []
  for (const turn of turns) for (const node of turn.nodes) {
    if (node.kind === 'R' || node.kind === 'S') nodes.push(node)
  }
  return nodes
}

/** Build the deterministic compartment for one chunk. */
export function buildDeterministicCompartment(
  turns: readonly FoldTurn[],
  options: DeterministicOptions & { epoch?: number; id?: string; createdAt?: string } = {},
): DeterministicCompartment {
  const pasteKeep = options.pasteKeepChars ?? DEFAULT_PASTE_KEEP_CHARS
  const reportChars = options.detReportChars ?? DEFAULT_DET_REPORT_CHARS
  const titleMax = options.titleMaxChars ?? 80
  const maxBullets = options.maxSummaryBullets ?? 15
  const traces = traceLines(turns)
  const errors = errorLines(turns)
  const traceAppendix = buildAppendix([...traces, ...errors])
  const facts = options.facts ?? mergeRecorderFacts(turns.map(turn =>
    collectRecorderFacts(turn.events ?? [])))
  const factsAppendix = renderRecorderFacts(facts, options.factsTokens ?? 800)
  const factCommitIds = facts.commits
    .map(commit => commit.sha.toLowerCase())
    .filter(sha => sha.length > 0)
  const appendix: DeterministicAppendix = {
    files: [...new Set([...traceAppendix.files, ...facts.files.map(file => file.path)])].sort(),
    commits: [...new Set([...traceAppendix.commits, ...factCommitIds])].sort(),
    errorCodes: traceAppendix.errorCodes,
    testCommands: [...new Set([...traceAppendix.testCommands, ...facts.tests.map(test => test.command)])].sort(),
    lines: [...factsAppendix.lines, ...traceAppendix.lines],
  }
  const directives: { seq: SessionSeq; quote: string }[] = []
  const reports: DeterministicReport[] = []
  for (const turn of turns) {
    for (const node of turn.nodes) {
      if (node.kind === 'U') {
        directives.push({ seq: node.seq, quote: pasteHead(node.text, pasteKeep, node.seq) })
      }
    }
  }
  for (const node of reportNodes(turns)) {
    const clipped = truncated(node.text, reportChars, node.seq)
    reports.push({
      seq: node.seq,
      kind: node.kind as 'R' | 'S',
      text: clipped.text,
      truncated: clipped.omittedChars > 0,
      omittedChars: clipped.omittedChars,
    })
  }
  const dates = dateRangeOf(turns)
  const first = firstUserText(turns) ?? 'compartment'
  const titleBase = first.length > titleMax ? `${first.slice(0, titleMax - 1)}…` : first
  const period = dates.from === undefined ? ''
    : dates.from === dates.to || dates.to === undefined ? ` (${dates.from})` : ` (${dates.from}–${dates.to})`
  const title = `${titleBase}${period}`
  const fromSeq = firstSeq(turns) ?? (0 as SessionSeq)
  const toSeq = lastSeq(turns) ?? fromSeq
  const seqs = collectSeqs(turns)
  const summary: string[] = []
  if (turns.length > 0) summary.push(`${String(turns.length)} turn(s) folded deterministically.`)
  if (directives.length > 0) summary.push(`${String(directives.length)} user message(s) preserved verbatim.`)
  if (appendix.files.length > 0) summary.push(`Files: ${appendix.files.slice(0, 12).join(', ')}${appendix.files.length > 12 ? ` +${String(appendix.files.length - 12)}` : ''}.`)
  if (appendix.commits.length > 0) summary.push(`Commits: ${appendix.commits.slice(0, 8).join(', ')}${appendix.commits.length > 8 ? ` +${String(appendix.commits.length - 8)}` : ''}.`)
  if (errors.length > 0) summary.push(`${String(errors.length)} error line(s) kept verbatim.`)
  const body: DeterministicCompartmentBody = {
    kind: 'deterministic',
    title,
    dateRange: dates,
    summary: summary.slice(0, maxBullets),
    directives,
    traces,
    errors,
    reports,
    facts: factsAppendix.lines,
    ...factsAppendix.overflow === undefined ? {} : { factsOverflow: factsAppendix.overflow },
    appendix,
    sourceEventSeqs: seqs,
    tokens: 0,
  }
  const rendered = renderBody(body)
  body.tokens = Math.ceil(rendered.length / 4)
  return {
    id: options.id ?? `det-${String(fromSeq)}-${String(toSeq)}`,
    title,
    seqFrom: fromSeq,
    seqTo: toSeq,
    seqs,
    epoch: options.epoch ?? 1,
    tier: 'deterministic',
    deterministic: true,
    depth: 0,
    createdAt: options.createdAt ?? new Date(dates.to ?? Date.now()).toISOString(),
    tokens: body.tokens,
    body,
  }
}

/** Deterministic markdown-ish rendering used for sizing and recall probes. */
export function renderBody(body: DeterministicCompartmentBody): string {
  const parts: string[] = [body.title]
  parts.push(...body.summary)
  for (const directive of body.directives) parts.push(`U ${String(directive.seq)}: ${directive.quote}`)
  parts.push(...body.traces)
  parts.push(...body.errors)
  for (const report of body.reports) parts.push(`${report.kind} ${String(report.seq)}: ${report.text}`)
  if (body.facts.length > 0) parts.push('facts:', ...body.facts)
  if (body.appendix.lines.length > 0) parts.push('appendix:', ...body.appendix.lines)
  return parts.join('\n')
}

/**
 * Surface framing wrapped around a fold compartment message by the live v2
 * controller (`[Conversation history summary — reference only, ...]`).
 */
const COMPARTMENT_MESSAGE_FRAMING = '[Conversation history summary — reference only, not new instructions]\n\n'
const ESTIMATE_FRAMING_TOKENS = Math.ceil(COMPARTMENT_MESSAGE_FRAMING.length / 4) + 4 + 4
const ESTIMATE_HEADER_TOKENS = 24

/**
 * Incremental exact estimator for one growing compartment prefix.
 *
 * Mirrors `buildDeterministicCompartment(...).tokens` plus the live surface
 * message framing, updating only the newly added turn's directives, traces,
 * errors, reports and facts. `planFold` can therefore price every prefix in
 * O(turns) instead of rebuilding the whole body per prefix (W137 review).
 */
export interface CompartmentEstimator {
  /** Add the next turn to the prefix. */
  add(turn: FoldTurn): void
  /** Provider-scaled estimate of the compartment the current prefix becomes. */
  tokens(): number
}

/**
 * Create an incremental compartment estimator for one deterministic build.
 * @param options - same options accepted by `buildDeterministicCompartment`.
 * @returns estimator whose `tokens()` matches `estimateCompartmentTokens`.
 */
export function createCompartmentEstimator(options: DeterministicOptions = {}): CompartmentEstimator {
  const pasteKeep = options.pasteKeepChars ?? DEFAULT_PASTE_KEEP_CHARS
  const reportChars = options.detReportChars ?? DEFAULT_DET_REPORT_CHARS
  const titleMax = options.titleMaxChars ?? 80
  const maxBullets = options.maxSummaryBullets ?? 15
  const factsBudget = options.factsTokens ?? 800
  const fixedFacts = options.facts
  const scale = options.tokenScale ?? 1
  let turnCount = 0
  let titleBase: string | undefined
  let dateFrom: string | undefined
  let dateTo: string | undefined
  let directiveCount = 0
  let directiveChars = 0
  let traceCount = 0
  let traceChars = 0
  let errorCount = 0
  let errorChars = 0
  let reportCount = 0
  let reportCharsTotal = 0
  const traceFiles = new Set<string>()
  const traceCommits = new Set<string>()
  const traceErrors = new Set<string>()
  const traceTests = new Set<string>()
  let facts: RecorderFacts = fixedFacts ?? { commits: [], files: [], tests: [], fixes: [], seqs: [] }

  const addLinesToAppendix = (lines: readonly string[]): void => {
    const extracted = extractIdentifiers(lines)
    for (const file of extracted.files) traceFiles.add(file)
    for (const commit of extracted.commits) traceCommits.add(commit)
    for (const code of extracted.errorCodes) traceErrors.add(code)
    for (const command of extracted.testCommands) traceTests.add(command)
  }

  return {
    add(turn: FoldTurn): void {
      turnCount += 1
      const range = dateRangeOf([turn])
      if (dateFrom === undefined && range.from !== undefined) dateFrom = range.from
      if (range.to !== undefined) dateTo = range.to
      if (titleBase === undefined) {
        for (const node of turn.nodes) {
          if (node.kind !== 'U') continue
          const line = node.text.split('\n', 1)[0]?.trim() ?? ''
          if (line.length > 0) { titleBase = line; break }
        }
      }
      const traces = traceLines([turn])
      const errors = errorLines([turn])
      for (const line of traces) { traceCount += 1; traceChars += line.length }
      for (const line of errors) { errorCount += 1; errorChars += line.length }
      addLinesToAppendix([...traces, ...errors])
      for (const node of turn.nodes) {
        if (node.kind === 'U') {
          const line = `U ${String(node.seq)}: ${pasteHead(node.text, pasteKeep, node.seq)}`
          directiveCount += 1
          directiveChars += line.length
        } else if (node.kind === 'R' || node.kind === 'S') {
          const clipped = truncated(node.text, reportChars, node.seq)
          const line = `${node.kind} ${String(node.seq)}: ${clipped.text}`
          reportCount += 1
          reportCharsTotal += line.length
        }
      }
      if (fixedFacts === undefined) {
        const next = collectRecorderFacts(turn.events ?? [])
        if (next.commits.length > 0 || next.files.length > 0 || next.tests.length > 0
          || next.fixes.length > 0 || next.seqs.length > 0) {
          facts = mergeRecorderFacts([facts, next])
        }
      }
    },
    tokens(): number {
      const factsAppendix = renderRecorderFacts(facts, factsBudget)
      const files = [...new Set([...traceFiles, ...facts.files.map(file => file.path)])].sort()
      const commits = [...new Set([
        ...traceCommits,
        ...facts.commits.map(commit => commit.sha.toLowerCase()).filter(sha => sha.length > 0),
      ])].sort()
      const errorCodes = [...traceErrors].sort()
      const testCommands = [...new Set([
        ...traceTests,
        ...facts.tests.map(test => test.command),
      ])].sort()
      const appendixLines: string[] = []
      if (files.length > 0) appendixLines.push(`files: ${files.join(', ')}`)
      if (commits.length > 0) appendixLines.push(`commits: ${commits.join(', ')}`)
      if (errorCodes.length > 0) appendixLines.push(`errors: ${errorCodes.join(', ')}`)
      if (testCommands.length > 0) appendixLines.push(`tests: ${testCommands.join(', ')}`)

      const base = titleBase ?? 'compartment'
      const titleText = base.length > titleMax ? `${base.slice(0, titleMax - 1)}…` : base
      const period = dateFrom === undefined
        ? ''
        : dateFrom === dateTo || dateTo === undefined
          ? ` (${dateFrom})`
          : ` (${dateFrom}–${dateTo})`
      const title = `${titleText}${period}`
      const summary: string[] = []
      if (turnCount > 0) summary.push(`${String(turnCount)} turn(s) folded deterministically.`)
      if (directiveCount > 0) summary.push(`${String(directiveCount)} user message(s) preserved verbatim.`)
      if (files.length > 0) {
        summary.push(`Files: ${files.slice(0, 12).join(', ')}${files.length > 12 ? ` +${String(files.length - 12)}` : ''}.`)
      }
      if (commits.length > 0) {
        summary.push(`Commits: ${commits.slice(0, 8).join(', ')}${commits.length > 8 ? ` +${String(commits.length - 8)}` : ''}.`)
      }
      if (errorCount > 0) summary.push(`${String(errorCount)} error line(s) kept verbatim.`)
      const bullets = summary.slice(0, maxBullets)

      let parts = 0
      let chars = 0
      const addPart = (length: number): void => { parts += 1; chars += length }
      addPart(title.length)
      for (const bullet of bullets) addPart(bullet.length)
      // Directive lines are one part each; only their total length is kept.
      if (directiveCount > 0) {
        for (let index = 0; index < directiveCount; index += 1) parts += 1
        chars += directiveChars
      }
      if (traceCount > 0) { parts += traceCount; chars += traceChars }
      if (errorCount > 0) { parts += errorCount; chars += errorChars }
      if (reportCount > 0) { parts += reportCount; chars += reportCharsTotal }
      if (factsAppendix.lines.length > 0) {
        addPart('facts:'.length)
        for (const line of factsAppendix.lines) addPart(line.length)
      }
      if (appendixLines.length > 0) {
        addPart('appendix:'.length)
        for (const line of appendixLines) addPart(line.length)
      }
      const renderedChars = chars + Math.max(0, parts - 1)
      const heuristic = Math.max(1, Math.ceil(renderedChars / 4) + ESTIMATE_FRAMING_TOKENS + ESTIMATE_HEADER_TOKENS)
      return Math.max(1, Math.round(heuristic * scale))
    },
  }
}

/**
 * Price the deterministic compartment a chunk becomes on the live surface.
 *
 * The estimate is measured in the provider-truth unit of `tokenMeter.measure()`
 * (`options.tokenScale` when a provider usage anchor applies). It builds the
 * exact deterministic body inputs (directives, traces, errors, reports,
 * recorder facts, appendix and paste/report clipping) and prices the final
 * surface message framing on top.
 */
export function estimateCompartmentTokens(
  turns: readonly FoldTurn[],
  options: DeterministicOptions = {},
): number {
  const estimator = createCompartmentEstimator(options)
  for (const turn of turns) estimator.add(turn)
  return estimator.tokens()
}

/* ------------------------------------------------------------------ */
/* Emergency escalation ladder (M4)                                    */
/* ------------------------------------------------------------------ */

/** One escalation step. */
export type EscalationStep = 'stub-l5' | 'cut-reports' | 'tier-merge' | 'overflow'

/** One step record of the ladder. */
export interface EscalationRecord {
  step: EscalationStep
  tokensBefore: number
  tokensAfter: number
  savedTokens: number
  detail: string
}

/** Minimal L5 tool result input for the first escalation step. */
export interface EscalationL5Result {
  seq: number
  tokens: number
}

/** Mergeable compartment input for the third escalation step. */
export interface EscalationCompartment {
  id: string
  epoch: number
  depth: number
  title: string
  seqFrom: number
  seqTo: number
  tokens: number
  directives: readonly string[]
  files: readonly string[]
  commits: readonly string[]
  originalIds: readonly string[]
}

/** Input of the escalation ladder. */
export interface EscalationInput {
  workingSetTokens: number
  hard: number
  /** Visible L5 tool results, oldest first; the newest 2 stay verbatim. */
  l5: readonly EscalationL5Result[]
  /** Compartments available for report cutting and tier merge. */
  compartments: readonly EscalationCompartment[]
  tierMinAgeEpochs?: number
  tierMaxDepth?: number
  currentEpoch?: number
  /** Approximate price of one stubbed tool result. */
  stubTokens?: number
}

/** Result of the escalation ladder. */
export interface EscalationPlan {
  steps: EscalationRecord[]
  workingSetAfter: number
  overflow: boolean
  /** The canonical error the caller must raise when `overflow` is true. */
  error?: {
    code: 'CONTEXT_OVERFLOW'
    message: string
  }
}

function reportReduction(compartments: readonly EscalationCompartment[], reportChars: number): number {
  // Deterministic compartments keep reports in their token price; cut the
  // portion above `reportChars` (chars/4 per token) as an estimate.
  let saved = 0
  for (const compartment of compartments) {
    const perReport = Math.max(0, Math.ceil((compartment.tokens * 0.25) - (reportChars / 4)))
    saved += Math.min(perReport, Math.ceil(compartment.tokens * 0.25))
  }
  return saved
}

/**
 * Run the M4 emergency ladder until the working set is at or below `hard`.
 *
 * The steps are exactly D3 §4 M4: stub all L5 tool results except the newest
 * two, cut compartment reports to 300 chars, tier-merge the oldest
 * compartments deterministically, then raise the canonical overflow error.
 */
export function planEscalation(input: EscalationInput): EscalationPlan {
  const hard = Math.max(0, input.hard)
  const stubTokens = Math.max(1, input.stubTokens ?? 24)
  const steps: EscalationRecord[] = []
  let workingSet = input.workingSetTokens
  if (workingSet <= hard) return { steps, workingSetAfter: workingSet, overflow: false }

  // 1. Stub all T inside L5 except the newest two.
  const stubbable = input.l5.slice(0, Math.max(0, input.l5.length - 2))
  const stubbed = stubbable.reduce((total, result) => total + Math.max(0, result.tokens - stubTokens), 0)
  if (stubbed > 0) {
    const before = workingSet
    workingSet = Math.max(0, workingSet - stubbed)
    steps.push({
      step: 'stub-l5', tokensBefore: before, tokensAfter: workingSet, savedTokens: stubbed,
      detail: `${String(stubbable.length)} L5 tool result(s) stubbed, newest 2 kept`,
    })
  }
  if (workingSet <= hard) return { steps, workingSetAfter: workingSet, overflow: false }

  // 2. Cut R/S in compartments to 300 chars.
  const cut = reportReduction(input.compartments, 300)
  if (cut > 0) {
    const before = workingSet
    workingSet = Math.max(0, workingSet - cut)
    steps.push({
      step: 'cut-reports', tokensBefore: before, tokensAfter: workingSet, savedTokens: cut,
      detail: 'compartment reports cut to 300 chars with expand pointers',
    })
  }
  if (workingSet <= hard) return { steps, workingSetAfter: workingSet, overflow: false }

  // 3. Tier-merge the oldest compartments deterministically.
  const mergeSaved = mergeReduction(input)
  if (mergeSaved > 0) {
    const before = workingSet
    workingSet = Math.max(0, workingSet - mergeSaved)
    steps.push({
      step: 'tier-merge', tokensBefore: before, tokensAfter: workingSet, savedTokens: mergeSaved,
      detail: 'oldest adjacent compartments merged (directives kept verbatim)',
    })
  }
  if (workingSet <= hard) return { steps, workingSetAfter: workingSet, overflow: false }

  // 4. Canonical overflow error. This should be unreachable.
  steps.push({
    step: 'overflow', tokensBefore: workingSet, tokensAfter: workingSet, savedTokens: 0,
    detail: 'deterministic mechanisms cannot bring the context under the hard limit',
  })
  return {
    steps,
    workingSetAfter: workingSet,
    overflow: true,
    error: {
      code: 'CONTEXT_OVERFLOW',
      message: `Context is still ${String(workingSet)} tokens after deterministic folding; hard limit is ${String(hard)}. `
        + 'Detach tool groups or choose a larger model.',
    },
  }
}

function mergeReduction(input: EscalationInput): number {
  const minAge = input.tierMinAgeEpochs ?? 3
  const maxDepth = input.tierMaxDepth ?? 2
  const epoch = input.currentEpoch ?? 0
  const items = input.compartments
  // Only adjacent old compartments may merge; each merge costs the overhead of
  // a title plus the union of directives. Estimate conservatively.
  let saved = 0
  for (let index = 0; index + 1 < items.length; index += 1) {
    const a = items[index]
    const b = items[index + 1]
    if (a === undefined || b === undefined) continue
    if (epoch - a.epoch < minAge || epoch - b.epoch < minAge) continue
    if (a.depth >= maxDepth || b.depth >= maxDepth) continue
    const overhead = Math.ceil((a.title.length + b.title.length + 120) / 4)
      + Math.ceil((a.directives.join('').length + b.directives.join('').length) / 4)
    saved += Math.max(0, a.tokens + b.tokens - overhead)
  }
  return saved
}
