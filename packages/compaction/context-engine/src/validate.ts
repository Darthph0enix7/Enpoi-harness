/**
 * Keeper output validation (D3 §4 M3).
 *
 * One model response is accepted only when it parses, matches the strict
 * schema and field limits, cites only seqs inside the chunk, quotes user
 * messages verbatim, covers every identifier from the chunk's trace/error
 * lines (directly or through the always-attached deterministic appendix), and
 * is smaller than the chunk it replaces. Every failure is a typed error the
 * caller can hand back for exactly one retry.
 *
 * @module @deepseek-ai/dsh-context-engine/validate
 */

import type { FoldChunk, FoldTurn } from './fold-types.ts'
import { extractIdentifiers, type DeterministicAppendix } from './deterministic.ts'
import {
  KEEPER_FIELD_LIMITS,
  type KeeperChange,
  type KeeperDecision,
  type KeeperDirective,
  type KeeperFix,
  type KeeperMemoryCandidate,
  type KeeperOpenItem,
  type KeeperOutput,
} from './keeper-schema.ts'

/** Typed validation failure kinds. */
export type KeeperValidationCode =
  | 'json-parse'
  | 'schema'
  | 'field-limit'
  | 'seq-outside-chunk'
  | 'quote-not-verbatim'
  | 'identifier-coverage'
  | 'oversize'

/** One validation error. */
export interface KeeperValidationError {
  code: KeeperValidationCode
  path: string
  message: string
}

/** Input for {@link validateKeeperOutput}. */
export interface KeeperValidationContext {
  chunk: Pick<FoldChunk, 'turns' | 'fromSeq' | 'toSeq' | 'seqs' | 'tokens'>
  appendix: DeterministicAppendix
  /** Override the user-message lookup; defaults to the chunk's U nodes. */
  userTexts?: ReadonlyMap<number, string>
  /**
   * Chunks at or below this size are exempt from the "smaller than the chunk"
   * rule: a valid JSON envelope is larger than a few-token span, and rejecting
   * it would make the Keeper unusable on tiny folds.
   */
  outputFloorTokens?: number
  /** Override the chunk price; defaults to `chunk.tokens`. */
  chunkTokens?: number
}

/** Identifier coverage detail. */
export interface KeeperCoverage {
  identifiers: number
  inOutput: number
  byAppendix: number
  missing: string[]
}

/** Result of one validation attempt. */
export interface KeeperValidationResult {
  ok: boolean
  value?: KeeperOutput
  errors: KeeperValidationError[]
  appendix: DeterministicAppendix
  outputTokens: number
  chunkTokens: number
  coverage: KeeperCoverage
}

function err(code: KeeperValidationCode, path: string, message: string): KeeperValidationError {
  return { code, path, message }
}

function stripFences(raw: string): string {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)
  return fenced?.[1]?.trim() ?? trimmed
}

/** Extract the first balanced JSON object from a prose-wrapped reply. */
function firstJsonObject(text: string): string | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return undefined
}

/** Parse an untrusted model reply into JSON, reporting a typed error. */
export function parseKeeperJson(raw: string): { ok: true; value: unknown } | { ok: false; error: KeeperValidationError } {
  const stripped = stripFences(raw)
  try {
    return { ok: true, value: JSON.parse(stripped) as unknown }
  } catch (error: unknown) {
    // Some routers prepend prose. A single balanced object is the intended
    // reply; extracting it keeps a valid answer usable without accepting a
    // malformed payload.
    const candidate = firstJsonObject(stripped)
    if (candidate !== undefined) {
      try {
        return { ok: true, value: JSON.parse(candidate) as unknown }
      } catch {
        // Fall through to the original error.
      }
    }
    return {
      ok: false,
      error: err('json-parse', '$', `response is not valid JSON: ${error instanceof Error ? error.message : String(error)}`),
    }
  }
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkString(
  value: unknown,
  path: string,
  max: number,
  errors: KeeperValidationError[],
): value is string {
  if (typeof value !== 'string') {
    errors.push(err('schema', path, 'must be a string'))
    return false
  }
  if (value.length > max) {
    errors.push(err('field-limit', path, `must be at most ${String(max)} characters`))
  }
  return true
}

function checkStringArray(
  value: unknown,
  path: string,
  maxItems: number,
  maxLength: number,
  errors: KeeperValidationError[],
): value is string[] {
  if (!Array.isArray(value)) {
    errors.push(err('schema', path, 'must be an array'))
    return false
  }
  if (value.length > maxItems) {
    errors.push(err('field-limit', path, `must have at most ${String(maxItems)} items`))
  }
  value.forEach((item, index) => checkString(item, `${path}[${String(index)}]`, maxLength, errors))
  return true
}

function checkSeq(value: unknown, path: string, errors: KeeperValidationError[]): value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    errors.push(err('schema', path, 'must be a non-negative safe integer'))
    return false
  }
  return true
}

function checkSeqArray(
  value: unknown,
  path: string,
  errors: KeeperValidationError[],
  chunkSeqs: ReadonlySet<number>,
): value is number[] {
  if (!Array.isArray(value)) {
    errors.push(err('schema', path, 'must be an array'))
    return false
  }
  if (value.length > KEEPER_FIELD_LIMITS.seqsMax) {
    errors.push(err('field-limit', path, `must have at most ${String(KEEPER_FIELD_LIMITS.seqsMax)} items`))
  }
  const seen: number[] = []
  for (const [index, item] of value.entries()) {
    if (!checkSeq(item, `${path}[${String(index)}]`, errors)) continue
    if (!chunkSeqs.has(item)) {
      errors.push(err('seq-outside-chunk', `${path}[${String(index)}]`, `seq ${String(item)} is outside the chunk`))
    }
    seen.push(item)
  }
  return true
}

function checkObjectArray(
  value: unknown,
  path: string,
  maxItems: number,
  errors: KeeperValidationError[],
  visit: (entry: JsonObject, entryPath: string) => void,
): void {
  if (!Array.isArray(value)) {
    errors.push(err('schema', path, 'must be an array'))
    return
  }
  if (value.length > maxItems) {
    errors.push(err('field-limit', path, `must have at most ${String(maxItems)} items`))
  }
  value.forEach((entry, index) => {
    const entryPath = `${path}[${String(index)}]`
    if (!isObject(entry)) {
      errors.push(err('schema', entryPath, 'must be an object'))
      return
    }
    visit(entry, entryPath)
  })
}

function applyDirective(
  value: unknown,
  output: KeeperOutput,
  errors: KeeperValidationError[],
  chunkSeqs: ReadonlySet<number>,
): void {
  checkObjectArray(value, '$.userDirectives', KEEPER_FIELD_LIMITS.directivesMax, errors, (entry, path) => {
    if (!checkSeq(entry['seq'], `${path}.seq`, errors)) return
    if (!chunkSeqs.has(entry['seq'] as number)) {
      errors.push(err('seq-outside-chunk', `${path}.seq`, `seq ${String(entry['seq'])} is outside the chunk`))
    }
    checkString(entry['quote'], `${path}.quote`, KEEPER_FIELD_LIMITS.quote, errors)
    const status = entry['status']
    if (status !== 'active' && status !== 'done' && status !== 'superseded') {
      errors.push(err('schema', `${path}.status`, 'must be active, done or superseded'))
    } else {
      output.userDirectives.push({
        seq: entry['seq'] as number,
        quote: entry['quote'] as string,
        status,
      })
    }
  })
}

function applyDecision(value: unknown, output: KeeperOutput, errors: KeeperValidationError[], chunkSeqs: ReadonlySet<number>): void {
  checkObjectArray(value, '$.decisions', KEEPER_FIELD_LIMITS.decisionsMax, errors, (entry, path) => {
    if (!checkString(entry['what'], `${path}.what`, KEEPER_FIELD_LIMITS.decisionText, errors)) return
    checkString(entry['why'], `${path}.why`, KEEPER_FIELD_LIMITS.decisionText, errors)
    checkStringArray(entry['rejected'], `${path}.rejected`, KEEPER_FIELD_LIMITS.rejectedMax, KEEPER_FIELD_LIMITS.decisionText, errors)
    checkSeqArray(entry['seqs'], `${path}.seqs`, errors, chunkSeqs)
    const decision: KeeperDecision = {
      what: entry['what'] as string,
      why: entry['why'] as string,
      rejected: Array.isArray(entry['rejected']) ? entry['rejected'] as string[] : [],
      seqs: Array.isArray(entry['seqs']) ? entry['seqs'] as number[] : [],
    }
    if (entry['supersedes'] !== undefined) {
      if (checkString(entry['supersedes'], `${path}.supersedes`, 256, errors)) {
        decision.supersedes = entry['supersedes'] as string
      }
    }
    output.decisions.push(decision)
  })
}

function applyChange(value: unknown, output: KeeperOutput, errors: KeeperValidationError[], chunkSeqs: ReadonlySet<number>): void {
  checkObjectArray(value, '$.changes', KEEPER_FIELD_LIMITS.changesMax, errors, (entry, path) => {
    checkStringArray(entry['files'], `${path}.files`, KEEPER_FIELD_LIMITS.filesMax, KEEPER_FIELD_LIMITS.file, errors)
    if (!checkString(entry['what'], `${path}.what`, KEEPER_FIELD_LIMITS.changeText, errors)) return
    checkString(entry['why'], `${path}.why`, KEEPER_FIELD_LIMITS.changeText, errors)
    checkSeqArray(entry['seqs'], `${path}.seqs`, errors, chunkSeqs)
    const change: KeeperChange = {
      files: Array.isArray(entry['files']) ? entry['files'] as string[] : [],
      what: entry['what'] as string,
      why: entry['why'] as string,
      seqs: Array.isArray(entry['seqs']) ? entry['seqs'] as number[] : [],
    }
    if (entry['commit'] !== undefined && checkString(entry['commit'], `${path}.commit`, 128, errors)) {
      change.commit = entry['commit'] as string
    }
    if (entry['tests'] !== undefined && checkString(entry['tests'], `${path}.tests`, 256, errors)) {
      change.tests = entry['tests'] as string
    }
    output.changes.push(change)
  })
}

function applyFix(value: unknown, output: KeeperOutput, errors: KeeperValidationError[], chunkSeqs: ReadonlySet<number>): void {
  checkObjectArray(value, '$.fixes', KEEPER_FIELD_LIMITS.fixesMax, errors, (entry, path) => {
    if (!checkString(entry['error'], `${path}.error`, KEEPER_FIELD_LIMITS.fixText, errors)) return
    checkString(entry['cause'], `${path}.cause`, KEEPER_FIELD_LIMITS.fixText, errors)
    checkString(entry['fix'], `${path}.fix`, KEEPER_FIELD_LIMITS.fixText, errors)
    checkSeqArray(entry['seqs'], `${path}.seqs`, errors, chunkSeqs)
    const fix: KeeperFix = {
      error: entry['error'] as string,
      cause: entry['cause'] as string,
      fix: entry['fix'] as string,
      seqs: Array.isArray(entry['seqs']) ? entry['seqs'] as number[] : [],
    }
    output.fixes.push(fix)
  })
}

function applyOpenItem(value: unknown, output: KeeperOutput, errors: KeeperValidationError[], chunkSeqs: ReadonlySet<number>): void {
  checkObjectArray(value, '$.openItems', KEEPER_FIELD_LIMITS.openItemsMax, errors, (entry, path) => {
    if (!checkString(entry['what'], `${path}.what`, KEEPER_FIELD_LIMITS.openItemText, errors)) return
    checkSeqArray(entry['seqs'], `${path}.seqs`, errors, chunkSeqs)
    const item: KeeperOpenItem = {
      what: entry['what'] as string,
      seqs: Array.isArray(entry['seqs']) ? entry['seqs'] as number[] : [],
    }
    output.openItems.push(item)
  })
}

function applyMemory(value: unknown, output: KeeperOutput, errors: KeeperValidationError[], chunkSeqs: ReadonlySet<number>): void {
  checkObjectArray(value, '$.memoryCandidates', KEEPER_FIELD_LIMITS.memoryCandidatesMax, errors, (entry, path) => {
    if (!checkString(entry['fact'], `${path}.fact`, KEEPER_FIELD_LIMITS.memoryText, errors)) return
    checkString(entry['category'], `${path}.category`, KEEPER_FIELD_LIMITS.category, errors)
    checkSeqArray(entry['seqs'], `${path}.seqs`, errors, chunkSeqs)
    const candidate: KeeperMemoryCandidate = {
      fact: entry['fact'] as string,
      category: entry['category'] as string,
      seqs: Array.isArray(entry['seqs']) ? entry['seqs'] as number[] : [],
    }
    output.memoryCandidates.push(candidate)
  })
}

/** Validate the parsed object against the strict schema. */
export function validateKeeperShape(
  value: unknown,
  chunkSeqs: ReadonlySet<number>,
): { value?: KeeperOutput; errors: KeeperValidationError[] } {
  const errors: KeeperValidationError[] = []
  if (!isObject(value)) {
    return { errors: [err('schema', '$', 'response must be a JSON object')] }
  }
  const output: KeeperOutput = {
    title: '',
    period: { fromSeq: 0, toSeq: 0 },
    summary: [],
    userDirectives: [],
    decisions: [],
    changes: [],
    fixes: [],
    openItems: [],
    vision: [],
    memoryCandidates: [],
  }
  checkString(value['title'], '$.title', KEEPER_FIELD_LIMITS.title, errors)
  output.title = typeof value['title'] === 'string' ? value['title'] : ''
  if (!isObject(value['period'])) {
    errors.push(err('schema', '$.period', 'must be an object'))
  } else {
    const period = value['period']
    if (checkSeq(period['fromSeq'], '$.period.fromSeq', errors)) {
      if (!chunkSeqs.has(period['fromSeq'] as number)) {
        errors.push(err('seq-outside-chunk', '$.period.fromSeq', `seq ${String(period['fromSeq'])} is outside the chunk`))
      }
      output.period.fromSeq = period['fromSeq'] as number
    }
    if (checkSeq(period['toSeq'], '$.period.toSeq', errors)) {
      if (!chunkSeqs.has(period['toSeq'] as number)) {
        errors.push(err('seq-outside-chunk', '$.period.toSeq', `seq ${String(period['toSeq'])} is outside the chunk`))
      }
      output.period.toSeq = period['toSeq'] as number
    }
    if (output.period.fromSeq > output.period.toSeq) {
      errors.push(err('schema', '$.period', 'fromSeq must not be greater than toSeq'))
    }
  }
  if (checkStringArray(value['summary'], '$.summary', KEEPER_FIELD_LIMITS.summaryMax, KEEPER_FIELD_LIMITS.summaryBullet, errors)) {
    output.summary = value['summary'] as string[]
  }
  if (output.summary.length < KEEPER_FIELD_LIMITS.summaryMin) {
    errors.push(err('field-limit', '$.summary', `must have at least ${String(KEEPER_FIELD_LIMITS.summaryMin)} bullet`))
  }
  applyDirective(value['userDirectives'], output, errors, chunkSeqs)
  applyDecision(value['decisions'], output, errors, chunkSeqs)
  applyChange(value['changes'], output, errors, chunkSeqs)
  applyFix(value['fixes'], output, errors, chunkSeqs)
  applyOpenItem(value['openItems'], output, errors, chunkSeqs)
  if (checkStringArray(value['vision'], '$.vision', KEEPER_FIELD_LIMITS.visionMax, KEEPER_FIELD_LIMITS.visionText, errors)) {
    output.vision = value['vision'] as string[]
  }
  applyMemory(value['memoryCandidates'], output, errors, chunkSeqs)
  return errors.length === 0 ? { value: output, errors } : { errors }
}

function chunkSeqSet(chunk: KeeperValidationContext['chunk']): Set<number> {
  if (chunk.seqs.length > 0) return new Set(chunk.seqs.map(seq => Number(seq)))
  const seqs = new Set<number>()
  for (const turn of chunk.turns) for (const node of turn.nodes) seqs.add(Number(node.seq))
  return seqs
}

/** User-message text by seq, from the chunk's U nodes. */
export function chunkUserTexts(turns: readonly FoldTurn[]): Map<number, string> {
  const texts = new Map<number, string>()
  for (const turn of turns) {
    for (const node of turn.nodes) {
      if (node.kind === 'U') texts.set(Number(node.seq), node.text)
    }
  }
  return texts
}

/** Validate the directives' quotes against the cited user messages. */
export function validateDirectiveQuotes(
  directives: readonly KeeperDirective[],
  userTexts: ReadonlyMap<number, string>,
): KeeperValidationError[] {
  const errors: KeeperValidationError[] = []
  directives.forEach((directive, index) => {
    const text = userTexts.get(directive.seq)
    if (text === undefined) {
      errors.push(err('quote-not-verbatim', `$.userDirectives[${String(index)}].seq`, `seq ${String(directive.seq)} is not a user message in the chunk`))
      return
    }
    if (!text.includes(directive.quote)) {
      errors.push(err('quote-not-verbatim', `$.userDirectives[${String(index)}].quote`, 'quote is not a verbatim substring of the cited user message'))
    }
  })
  return errors
}

function appendixIdentifiers(appendix: DeterministicAppendix): Set<string> {
  return new Set([
    ...appendix.files,
    ...appendix.commits,
    ...appendix.errorCodes,
    ...appendix.testCommands,
  ])
}

/** Collect the identifiers a chunk's trace and error lines require. */
export function chunkIdentifiers(turns: readonly FoldTurn[]): string[] {
  const lines: string[] = []
  for (const turn of turns) {
    if (turn.traceLine !== undefined) lines.push(turn.traceLine)
    for (const node of turn.nodes) {
      if (node.kind === 'trace' || node.kind === 'E') lines.push(node.text)
    }
  }
  const extracted = extractIdentifiers(lines)
  return [...new Set([
    ...extracted.files,
    ...extracted.commits,
    ...extracted.errorCodes,
    ...extracted.testCommands,
  ])]
}

/**
 * Validate one Keeper response end to end.
 *
 * The caller may retry exactly once with `errors`; a second failure falls back
 * to {@link buildDeterministicCompartment}.
 */
export function validateKeeperOutput(
  raw: string,
  context: KeeperValidationContext,
): KeeperValidationResult {
  const chunkSeqs = chunkSeqSet(context.chunk)
  const chunkTokens = context.chunkTokens ?? context.chunk.tokens
  const parsed = parseKeeperJson(raw)
  if (!parsed.ok) {
    return {
      ok: false, errors: [parsed.error], appendix: context.appendix, outputTokens: 0, chunkTokens,
      coverage: { identifiers: 0, inOutput: 0, byAppendix: 0, missing: [] },
    }
  }
  const shape = validateKeeperShape(parsed.value, chunkSeqs)
  const errors = [...shape.errors]
  const userTexts = context.userTexts ?? chunkUserTexts(context.chunk.turns)
  if (shape.value !== undefined) errors.push(...validateDirectiveQuotes(shape.value.userDirectives, userTexts))

  const serialized = shape.value === undefined ? '' : JSON.stringify(shape.value)
  const outputTokens = Math.ceil(serialized.length / 4)
  const appendixSet = appendixIdentifiers(context.appendix)
  const identifiers = chunkIdentifiers(context.chunk.turns)
  const outputSet = serialized
  const missing: string[] = []
  let inOutput = 0
  let byAppendix = 0
  for (const identifier of identifiers) {
    if (outputSet.includes(identifier)) {
      inOutput += 1
    } else if (appendixSet.has(identifier)) {
      byAppendix += 1
    } else {
      missing.push(identifier)
    }
  }
  if (missing.length > 0) {
    errors.push(err('identifier-coverage', '$.changes', `missing identifiers: ${missing.join(', ')}`))
  }
  const outputFloor = Math.max(0, Math.round(context.outputFloorTokens ?? 0))
  if (chunkTokens > outputFloor && outputTokens >= chunkTokens) {
    errors.push(err('oversize', '$', `output is ${String(outputTokens)} tokens, not smaller than the ${String(chunkTokens)}-token chunk`))
  }
  return {
    ok: errors.length === 0,
    ...shape.value === undefined ? {} : { value: shape.value },
    errors,
    appendix: context.appendix,
    outputTokens,
    chunkTokens,
    coverage: { identifiers: identifiers.length, inOutput, byAppendix, missing },
  }
}
