/**
 * Runtime validation for the canonical Jarvis worker protocol v1.
 *
 * Mirrors the hub's `contracts/jarvis-worker-protocol/v1/*.schema.json` (hub
 * commit 3d7c2aa). Unknown keys are rejected everywhere so the contract cannot
 * drift silently. The conformance vectors in `protocol/v1/vectors/` drive the
 * plugin test suite: every `valid: true` vector must pass and every
 * `valid: false` vector must fail.
 */
import { PROTOCOL_VERSION } from './types.ts'
import type {
  Ack, AskClosedEvent, AskOpenEvent, CapabilitiesResult, CapabilityManifest, EmbedChangedEvent, EmbedFingerprint, EmbedStatus,
  HubRequest, JobAcceptedEvent, SessionChangedEvent,
  JobActivityEvent, JobInspection, JobProgressEvent, JobResultEvent, PluginEvent, StatusEvent,
  ToolResultReply, ToolsListResult,
} from './types.ts'
import { EmbedEndpointError, parseEmbedRequest } from '../embed.ts'

/** One protocol refusal; `code` is stable and safe to branch on. */
export class ProtocolError extends Error {
  /**
   * @param code - stable machine code (`protocol/invalid`, `protocol/stale-fence`, …).
   * @param message - one human-readable sentence.
   * @param details - optional structured detail.
   */
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message)
    this.name = 'ProtocolError'
  }
}

/** Shipped goal character limit (doc 120 A2; settings `limits.goalMaxChars`). */
export const DEFAULT_GOAL_MAX_CHARS = 32_768

/** Optional validation overrides driven by live plugin settings. */
export interface ParseRequestOptions {
  /** Maximum `job.submit.goal` length in characters (default 32_768). */
  readonly goalMaxChars?: number
}

const JOB_ID = /^job_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u
const REQUEST_ID = /^req_[0-9A-Za-z]{8,64}$/u
const ASK_ID = /^ask_[0-9A-Za-z_-]{1,96}$/u
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u
const SHA256 = /^[a-f0-9]{64}$/u
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message: string, details?: Record<string, unknown>): never {
  throw new ProtocolError('protocol/invalid', message, details)
}

function keys(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`unexpected property "${key}"`, { key })
  }
  for (const key of required) {
    if (!(key in value)) fail(`missing property "${key}"`, { key })
  }
}

function text(value: unknown, name: string, min: number, max: number): string {
  if (typeof value !== 'string') fail(`"${name}" must be a string`)
  if (value.trim().length === 0 && min > 0) fail(`"${name}" must not be empty`)
  if (value.length < min) fail(`"${name}" is shorter than ${String(min)}`)
  if (value.length > max) fail(`"${name}" is longer than ${String(max)}`)
  return value
}

function optionalText(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(`"${name}" must be a string`)
  if (value.length > max) fail(`"${name}" is longer than ${String(max)}`)
  return value
}

function integer(value: unknown, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(`"${name}" must be a safe integer`)
  if (value < min) fail(`"${name}" must be at least ${String(min)}`)
  if (value > max) fail(`"${name}" must be at most ${String(max)}`)
  return value
}

function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') fail(`"${name}" must be a boolean`)
  return value
}

function stringArray(value: unknown, name: string, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) fail(`"${name}" must be an array`)
  if (value.length > maxItems) fail(`"${name}" has more than ${String(maxItems)} items`)
  return value.map((item: unknown, index: number) => text(item, `${name}[${String(index)}]`, 0, maxLength))
}

function jobId(value: unknown, name = 'jobId'): string {
  const id = text(value, name, 1, 128)
  if (!JOB_ID.test(id)) fail(`"${name}" has an invalid shape`, { [name]: id })
  return id
}

function requestId(value: unknown): string {
  const id = text(value, 'requestId', 1, 128)
  if (!REQUEST_ID.test(id)) fail('"requestId" has an invalid shape', { requestId: id })
  return id
}

function askId(value: unknown): string {
  const id = text(value, 'askId', 1, 128)
  if (!ASK_ID.test(id)) fail('"askId" has an invalid shape', { askId: id })
  return id
}

function fence(value: unknown): number {
  return integer(value, 'fence', 1)
}

function dateTime(value: unknown, name: string): string {
  const stamp = text(value, name, 1, 64)
  if (!DATETIME.test(stamp) || Number.isNaN(Date.parse(stamp))) fail(`"${name}" must be an RFC 3339 date-time`)
  return stamp
}

function jobBase(value: Record<string, unknown>): { jobId: string; fence: number; requestId: string } {
  return {
    jobId: jobId(value.jobId),
    fence: fence(value.fence),
    requestId: requestId(value.requestId),
  }
}

function limits(value: unknown): { tokens?: number; wallMs?: number; toolCalls?: number; maxOutputTokens?: number } | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('"limits" must be an object')
  keys(value, ['tokens', 'wallMs', 'toolCalls', 'maxOutputTokens'], [])
  return {
    ...value.tokens === undefined ? {} : { tokens: integer(value.tokens, 'limits.tokens', 1, 1_000_000_000) },
    ...value.wallMs === undefined ? {} : { wallMs: integer(value.wallMs, 'limits.wallMs', 1000, 86_400_000) },
    ...value.toolCalls === undefined ? {} : { toolCalls: integer(value.toolCalls, 'limits.toolCalls', 1, 1_000_000) },
    ...value.maxOutputTokens === undefined ? {} : { maxOutputTokens: integer(value.maxOutputTokens, 'limits.maxOutputTokens', 1, 1_000_000) },
  }
}

function context(value: unknown): {
  conversationTail: string[]; operatorFacts?: string[]; devices?: string[]; rules?: string[]; knowledge?: string
  serialKey?: string; targets?: 'harness'[]; urls?: string[]; paths?: string[]; project?: string
  automation?: string; workspace?: string; routeFallback?: boolean
} {
  if (!isRecord(value)) fail('"context" must be an object')
  keys(value, ['conversationTail', 'operatorFacts', 'devices', 'rules', 'knowledge', 'serialKey', 'targets',
    'urls', 'paths', 'project', 'automation', 'workspace', 'routeFallback'], ['conversationTail'])
  let serialKey: string | undefined
  if (value.serialKey !== undefined) {
    serialKey = text(value.serialKey, 'context.serialKey', 1, 128)
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(serialKey)) fail('"context.serialKey" has an invalid shape')
  }
  let targets: 'harness'[] | undefined
  if (value.targets !== undefined) {
    if (!Array.isArray(value.targets)) fail('"context.targets" must be an array')
    if (value.targets.length > 8) fail('"context.targets" has more than 8 items')
    const out: 'harness'[] = []
    for (const [index, item] of value.targets.entries()) {
      const target = text(item, `context.targets[${String(index)}]`, 1, 64)
      if (target !== 'harness') fail(`"context.targets[${String(index)}]" must be "harness"`)
      if (!out.includes('harness')) out.push('harness')
    }
    targets = out
  }
  let urls: string[] | undefined
  if (value.urls !== undefined) {
    urls = stringArray(value.urls, 'context.urls', 32, 2000)
    for (const [index, entry] of urls.entries()) {
      try {
        const parsed = new URL(entry)
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme')
      } catch {
        fail(`"context.urls[${String(index)}]" must be an http(s) URL`)
      }
    }
  }
  const paths = value.paths === undefined ? undefined : stringArray(value.paths, 'context.paths', 64, 2000)
  const project = optionalText(value.project, 'context.project', 500)
  const automation = optionalText(value.automation, 'context.automation', 500)
  const workspace = optionalText(value.workspace, 'context.workspace', 2000)
  const routeFallback = value.routeFallback === undefined ? undefined : bool(value.routeFallback, 'context.routeFallback')
  return {
    conversationTail: stringArray(value.conversationTail, 'context.conversationTail', 24, 2000),
    ...value.operatorFacts === undefined ? {} : { operatorFacts: stringArray(value.operatorFacts, 'context.operatorFacts', 64, 1000) },
    ...value.devices === undefined ? {} : { devices: stringArray(value.devices, 'context.devices', 32, 500) },
    ...value.rules === undefined ? {} : { rules: stringArray(value.rules, 'context.rules', 32, 500) },
    ...value.knowledge === undefined ? {} : { knowledge: text(value.knowledge, 'context.knowledge', 0, 65536) },
    ...serialKey === undefined ? {} : { serialKey },
    ...targets === undefined ? {} : { targets },
    ...urls === undefined ? {} : { urls },
    ...paths === undefined ? {} : { paths },
    ...project === undefined ? {} : { project },
    ...automation === undefined ? {} : { automation },
    ...workspace === undefined ? {} : { workspace },
    ...routeFallback === undefined ? {} : { routeFallback },
  }
}

/** Validate `job.submit.goal`, raising a structured `invalid_request` when too long (doc 120 A2). */
function goalText(value: unknown, max: number): string {
  if (typeof value !== 'string') fail('"goal" must be a string', { field: 'goal' })
  if (value.trim().length === 0) fail('"goal" must not be empty', { field: 'goal', reason: 'empty' })
  if (value.length > max) {
    throw new ProtocolError('invalid_request', `"goal" is longer than ${String(max)} characters`, {
      field: 'goal', reason: 'too long', limit: max,
    })
  }
  return value
}

function answer(value: unknown): 'allow-once' | 'deny' | { reply?: string; selections?: { id: string; selected: string[]; custom?: string }[] } {
  if (value === 'allow-once' || value === 'deny') return value
  if (!isRecord(value)) fail('"answer" must be "allow-once", "deny", or an object')
  keys(value, ['reply', 'selections'], [])
  if (value.selections !== undefined) {
    if (!Array.isArray(value.selections)) fail('"answer.selections" must be an array')
    if (value.selections.length > 8) fail('"answer.selections" has more than 8 items')
    for (const [index, entry] of value.selections.entries()) {
      if (!isRecord(entry)) fail(`"answer.selections[${String(index)}]" must be an object`)
      keys(entry, ['id', 'selected', 'custom'], ['id', 'selected'])
      text(entry.id, 'answer.selections[].id', 0, 96)
      if (!Array.isArray(entry.selected) || entry.selected.length > 12) fail('"answer.selections[].selected" must be an array of at most 12')
      entry.selected.forEach((item: unknown, i: number) => text(item, `answer.selections[].selected[${String(i)}]`, 0, 200))
      optionalText(entry.custom, 'answer.selections[].custom', 2000)
    }
  }
  const reply = optionalText(value.reply, 'answer.reply', 4000)
  return {
    ...reply === undefined ? {} : { reply },
    ...value.selections === undefined ? {} : {
      selections: (value.selections as Record<string, unknown>[]).map(entry => ({
        id: String(entry.id),
        selected: (entry.selected as unknown[]).map(String),
        ...entry.custom === undefined ? {} : { custom: String(entry.custom) },
      })),
    },
  }
}

function fact(value: unknown): { text: string; subject?: string; source?: string } {
  if (!isRecord(value)) fail('"fact" must be an object')
  keys(value, ['text', 'subject', 'source'], ['text'])
  return {
    text: text(value.text, 'fact.text', 1, 2000),
    ...value.subject === undefined ? {} : { subject: text(value.subject, 'fact.subject', 0, 200) },
    ...value.source === undefined ? {} : { source: text(value.source, 'fact.source', 0, 200) },
  }
}

/**
 * Validate one decoded hub request (`POST /v1/protocol/request`).
 * @param input - parsed JSON value.
 * @returns the typed canonical request.
 * @throws ProtocolError when the value violates protocol v1.
 */
export function parseRequest(input: unknown, options: ParseRequestOptions = {}): HubRequest {
  if (!isRecord(input)) fail('request body must be a JSON object')
  if (input.protocolVersion !== undefined) fail('unexpected property "protocolVersion"', { key: 'protocolVersion' })
  if (typeof input.type !== 'string') fail('"type" must be a string')
  switch (input.type) {
    case 'job.submit': {
      keys(input, ['type', 'jobId', 'fence', 'requestId', 'goal', 'context', 'limits', 'route', 'priority'],
        ['type', 'jobId', 'fence', 'requestId', 'goal', 'context'])
      const route = input.route === undefined ? undefined : text(input.route, 'route', 1, 128)
      if (route !== undefined && !ROUTE.test(route)) fail('"route" has an invalid shape')
      if (input.priority !== undefined && input.priority !== 'low' && input.priority !== 'normal' && input.priority !== 'high') {
        fail('"priority" must be low, normal, or high')
      }
      return {
        type: 'job.submit', ...jobBase(input),
        goal: goalText(input.goal, options.goalMaxChars ?? DEFAULT_GOAL_MAX_CHARS),
        context: context(input.context),
        ...limits(input.limits) === undefined ? {} : { limits: limits(input.limits)! },
        ...route === undefined ? {} : { route },
        ...input.priority === undefined ? {} : { priority: input.priority as 'low' | 'normal' | 'high' },
      }
    }
    case 'job.steer': {
      keys(input, ['type', 'jobId', 'fence', 'requestId', 'text'], ['type', 'jobId', 'fence', 'requestId', 'text'])
      return { type: 'job.steer', ...jobBase(input), text: text(input.text, 'text', 1, 8192) }
    }
    case 'job.cancel': {
      keys(input, ['type', 'jobId', 'fence', 'requestId', 'reason'], ['type', 'jobId', 'fence', 'requestId', 'reason'])
      return { type: 'job.cancel', ...jobBase(input), reason: text(input.reason, 'reason', 1, 500) }
    }
    case 'ask.answer': {
      keys(input, ['type', 'askId', 'jobId', 'fence', 'requestId', 'answer', 'answeredBy'],
        ['type', 'askId', 'jobId', 'fence', 'requestId', 'answer', 'answeredBy'])
      if (input.answeredBy !== 'operator' && input.answeredBy !== 'fast-agent') fail('"answeredBy" must be "operator" or "fast-agent"')
      return {
        type: 'ask.answer', ...jobBase(input),
        askId: askId(input.askId),
        answer: answer(input.answer),
        answeredBy: input.answeredBy,
      }
    }
    case 'memory.add': {
      keys(input, ['type', 'requestId', 'fact', 'reason'], ['type', 'requestId', 'fact', 'reason'])
      return {
        type: 'memory.add', requestId: requestId(input.requestId),
        fact: fact(input.fact), reason: text(input.reason, 'reason', 0, 500),
      }
    }
    case 'memory.confirm':
    case 'memory.rescind': {
      keys(input, ['type', 'requestId', 'factId', 'reason'], ['type', 'requestId', 'factId', 'reason'])
      return {
        type: input.type, requestId: requestId(input.requestId),
        factId: text(input.factId, 'factId', 1, 96), reason: text(input.reason, 'reason', 0, 500),
      }
    }
    case 'status.get': {
      keys(input, ['type', 'requestId'], ['type', 'requestId'])
      return { type: 'status.get', requestId: requestId(input.requestId) }
    }
    case 'tools.refresh': {
      keys(input, ['type', 'requestId'], ['type', 'requestId'])
      return { type: 'tools.refresh', requestId: requestId(input.requestId) }
    }
    case 'stream.ack': {
      keys(input, ['type', 'seq'], ['type', 'seq'])
      return { type: 'stream.ack', seq: integer(input.seq, 'seq', 0) }
    }
    case 'job.inspect': {
      keys(input, ['type', 'jobId', 'fence', 'requestId', 'depth'], ['type', 'jobId', 'fence', 'requestId'])
      return {
        type: 'job.inspect', ...jobBase(input),
        ...input.depth === undefined ? {} : { depth: integer(input.depth, 'depth', 1, 200) },
      }
    }
    case 'job.question': {
      keys(input, ['type', 'jobId', 'fence', 'requestId', 'question'], ['type', 'jobId', 'fence', 'requestId', 'question'])
      return { type: 'job.question', ...jobBase(input), question: text(input.question, 'question', 1, 2000) }
    }
    case 'tools.list': {
      keys(input, ['type', 'requestId'], ['type', 'requestId'])
      return { type: 'tools.list', requestId: requestId(input.requestId) }
    }
    case 'capabilities.get': {
      keys(input, ['type', 'requestId', 'depth'], ['type', 'requestId'])
      return {
        type: 'capabilities.get', requestId: requestId(input.requestId),
        ...input.depth === undefined ? {} : { depth: integer(input.depth, 'depth', 1, 5) },
      }
    }
    case 'tool.call': {
      keys(input, ['type', 'requestId', 'tool', 'arguments', 'timeoutMs', 'jobId', 'fence', 'automationId', 'runId'],
        ['type', 'requestId', 'tool', 'arguments'])
      const name = text(input.tool, 'tool', 1, 160)
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/u.test(name)) fail('"tool" has an invalid shape', { tool: name })
      if (!isRecord(input.arguments)) fail('"arguments" must be an object')
      const timeoutMs = input.timeoutMs === undefined ? undefined : integer(input.timeoutMs, 'timeoutMs', 1, 600_000)
      let job: { jobId: string; fence: number } | undefined
      if (input.jobId !== undefined || input.fence !== undefined) {
        if (input.jobId === undefined || input.fence === undefined) fail('"jobId" and "fence" must be supplied together')
        job = { jobId: jobId(input.jobId), fence: fence(input.fence) }
      }
      let automationId: string | undefined
      if (input.automationId !== undefined) {
        automationId = text(input.automationId, 'automationId', 1, 128)
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(automationId)) fail('"automationId" has an invalid shape', { automationId })
      }
      const runId = input.runId === undefined ? undefined : text(input.runId, 'runId', 1, 128)
      if (job !== undefined && automationId !== undefined) fail('"tool.call" takes jobId/fence or automationId, not both')
      if (job === undefined && automationId === undefined) fail('"tool.call" requires jobId/fence or automationId')
      if (runId !== undefined && automationId === undefined) fail('"runId" requires automationId')
      return {
        type: 'tool.call', requestId: requestId(input.requestId), tool: name,
        arguments: input.arguments,
        ...timeoutMs === undefined ? {} : { timeoutMs },
        ...job === undefined ? {} : job,
        ...automationId === undefined ? {} : { automationId },
        ...runId === undefined ? {} : { runId },
      }
    }
    default:
      fail(`unknown message type "${input.type}"`, { type: input.type })
  }
}

/** Over-the-wire acknowledgement shape. */
function validateJobEventBase(value: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  // `seq` is required on progress/activity and optional (but >=1) elsewhere:
  // the hub's Go decoders accept it on every event, the JSON schemas list it
  // only where it is mandatory.
  keys(value, ['type', 'jobId', 'fence', 'seq', ...allowed], ['type', 'jobId', 'fence', ...required])
  jobId(value.jobId)
  fence(value.fence)
  if (value.seq !== undefined) integer(value.seq, 'seq', 1)
}

function validateAskOpen(value: Record<string, unknown>): AskOpenEvent {
  validateJobEventBase(value, ['askId', 'kind', 'text', 'options', 'tool', 'effect', 'exact', 'arguments', 'callId', 'expiresAt'],
    ['askId', 'kind', 'text', 'options', 'expiresAt'])
  askId(value.askId)
  if (value.kind !== 'approval' && value.kind !== 'question') fail('"kind" must be approval or question')
  text(value.text, 'text', 1, 2000)
  if (!Array.isArray(value.options)) fail('"options" must be an array')
  if (value.options.length > 12) fail('"options" has more than 12 items')
  for (const [index, option] of value.options.entries()) {
    if (!isRecord(option)) fail(`"options[${String(index)}]" must be an object`)
    keys(option, ['label', 'description'], ['label'])
    text(option.label, 'options[].label', 1, 100)
    optionalText(option.description, 'options[].description', 300)
  }
  optionalText(value.tool, 'tool', 96)
  if (value.effect !== undefined && !['R0', 'R1', 'R2', 'R3'].includes(String(value.effect))) fail('"effect" is not an effect class')
  if (value.exact !== undefined) bool(value.exact, 'exact')
  if (value.arguments !== undefined && !isRecord(value.arguments)) fail('"arguments" must be an object')
  if (value.exact === true && (value.tool === undefined || value.arguments === undefined)) fail('an exact approval needs a tool and its arguments')
  optionalText(value.callId, 'callId', 160)
  dateTime(value.expiresAt, 'expiresAt')
  return value as unknown as AskOpenEvent
}

function validateAskClosed(value: Record<string, unknown>): AskClosedEvent {
  validateJobEventBase(value, ['askId', 'outcome', 'by'], ['askId', 'outcome', 'by'])
  askId(value.askId)
  if (!['answered', 'expired', 'cancelled', 'timeout', 'changed'].includes(String(value.outcome))) fail('invalid ask outcome')
  if (!['operator', 'fast-agent', 'plugin', 'local', 'hub'].includes(String(value.by))) fail('invalid ask closer')
  return value as unknown as AskClosedEvent
}

function validateJobResult(value: Record<string, unknown>): JobResultEvent {
  validateJobEventBase(value, ['status', 'summary', 'details', 'artifacts', 'usage', 'stopReason', 'effects', 'changes', 'suggestions', 'trace', 'effectUnknownReason', 'outcome', 'reason', 'traceCompleteness'],
    ['status', 'summary'])
  if (!['done', 'failed', 'cancelled', 'budget', 'interrupted'].includes(String(value.status))) fail('invalid result status')
  text(value.summary, 'summary', 1, 4096)
  optionalText(value.details, 'details', 65536)
  if (value.artifacts !== undefined) {
    if (!Array.isArray(value.artifacts) || value.artifacts.length > 32) fail('"artifacts" must be an array of at most 32')
    for (const [index, artifact] of value.artifacts.entries()) {
      if (!isRecord(artifact)) fail(`"artifacts[${String(index)}]" must be an object`)
      keys(artifact, ['name', 'sha256', 'bytes'], ['name', 'sha256', 'bytes'])
      text(artifact.name, 'artifacts[].name', 1, 200)
      if (!SHA256.test(String(artifact.sha256))) fail('"artifacts[].sha256" is not a digest')
      integer(artifact.bytes, 'artifacts[].bytes', 0)
    }
  }
  if (value.usage !== undefined) {
    if (!isRecord(value.usage)) fail('"usage" must be an object')
    keys(value.usage, ['tokens', 'cost', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'provider', 'model'], ['tokens'])
    integer(value.usage.tokens, 'usage.tokens', 0)
    if (value.usage.cost !== undefined && (typeof value.usage.cost !== 'number' || !Number.isFinite(value.usage.cost) || value.usage.cost < 0)) fail('"usage.cost" must be a non-negative number')
    for (const bucket of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const) {
      if (value.usage[bucket] !== undefined) integer(value.usage[bucket], `usage.${bucket}`, 0)
    }
    optionalText(value.usage.provider, 'usage.provider', 128)
    optionalText(value.usage.model, 'usage.model', 128)
  }
  optionalText(value.stopReason, 'stopReason', 200)
  if (value.changes !== undefined) {
    if (!Array.isArray(value.changes) || value.changes.length > 64) fail('"changes" must be an array of at most 64')
    for (const [index, change] of value.changes.entries()) {
      if (!isRecord(change)) fail(`"changes[${String(index)}]" must be an object`)
      keys(change, ['kind', 'action', 'target', 'summary', 'at'], ['kind', 'action', 'target', 'summary', 'at'])
      text(change.kind, 'changes[].kind', 1, 64)
      if (!['create', 'update', 'delete', 'enable', 'disable'].includes(String(change.action))) fail('"changes[].action" is not a known action')
      text(change.target, 'changes[].target', 1, 512)
      text(change.summary, 'changes[].summary', 1, 1000)
      dateTime(change.at, 'changes[].at')
    }
  }
  if (value.suggestions !== undefined) {
    if (!Array.isArray(value.suggestions) || value.suggestions.length > 64) fail('"suggestions" must be an array of at most 64')
    for (const [index, suggestion] of value.suggestions.entries()) {
      if (!isRecord(suggestion)) fail(`"suggestions[${String(index)}]" must be an object`)
      keys(suggestion, ['kind', 'summary', 'evidence', 'title', 'body', 'trigger', 'confidence', 'context', 'payload'], ['kind', 'summary', 'evidence'])
      if (!['note', 'skill', 'tool', 'automation', 'memory', 'fact'].includes(String(suggestion.kind))) fail('"suggestions[].kind" is not a known suggestion kind')
      text(suggestion.summary, 'suggestions[].summary', 1, 1000)
      text(suggestion.evidence, 'suggestions[].evidence', 1, 2000)
      optionalText(suggestion.title, 'suggestions[].title', 200)
      optionalText(suggestion.body, 'suggestions[].body', 4000)
      optionalText(suggestion.trigger, 'suggestions[].trigger', 500)
      if (suggestion.confidence !== undefined && (typeof suggestion.confidence !== 'number' || !Number.isFinite(suggestion.confidence) || suggestion.confidence < 0 || suggestion.confidence > 1)) {
        fail('"suggestions[].confidence" must be a number between 0 and 1')
      }
      if (suggestion.payload !== undefined && !isRecord(suggestion.payload)) fail('"suggestions[].payload" must be an object')
      if (suggestion.context !== undefined) {
        if (!Array.isArray(suggestion.context) || suggestion.context.length > 24) fail('"suggestions[].context" must be an array of at most 24')
        for (const [ci, row] of suggestion.context.entries()) {
          if (!isRecord(row)) fail(`"suggestions[${String(index)}].context[${String(ci)}]" must be an object`)
          keys(row, ['kind', 'value', 'source'], ['kind', 'value'])
          text(row.kind, 'suggestions[].context[].kind', 1, 64)
          text(row.value, 'suggestions[].context[].value', 1, 1000)
          optionalText(row.source, 'suggestions[].context[].source', 32)
        }
      }
    }
  }
  if (value.trace !== undefined) {
    if (!Array.isArray(value.trace) || value.trace.length > 200) fail('"trace" must be an array of at most 200')
    for (const [index, entry] of value.trace.entries()) {
      if (!isRecord(entry)) fail(`"trace[${String(index)}]" must be an object`)
      keys(entry, ['tool', 'context', 'outcome', 'durationMs'], ['tool', 'context', 'outcome', 'durationMs'])
      text(entry.tool, 'trace[].tool', 1, 160)
      if (!Array.isArray(entry.context) || entry.context.length > 24) fail('"trace[].context" must be an array of at most 24')
      for (const [ci, row] of entry.context.entries()) {
        if (!isRecord(row)) fail(`"trace[${String(index)}].context[${String(ci)}]" must be an object`)
        keys(row, ['kind', 'value', 'source'], ['kind', 'value'])
        text(row.kind, 'trace[].context[].kind', 1, 64)
        text(row.value, 'trace[].context[].value', 1, 1000)
        optionalText(row.source, 'trace[].context[].source', 32)
      }
      if (entry.outcome !== 'ok' && entry.outcome !== 'error') fail('"trace[].outcome" must be ok or error')
      integer(entry.durationMs, 'trace[].durationMs', 0)
    }
  }
  optionalText(value.effectUnknownReason, 'effectUnknownReason', 1000)
  optionalText(value.outcome, 'outcome', 64)
  optionalText(value.reason, 'reason', 1000)
  if (value.traceCompleteness !== undefined) validateTraceCompleteness(value.traceCompleteness)
  if (value.effects === undefined) {
    if (value.status === 'done') fail('a done result must state its effects')
  } else if (!['none', 'applied', 'unknown'].includes(String(value.effects))) {
    fail('"effects" must be none, applied, or unknown')
  }
  return value as unknown as JobResultEvent
}

/**
 * Validate one plugin event against canonical v1.
 * @param input - decoded event value.
 * @returns the typed event.
 * @throws ProtocolError when the event violates v1.
 */
export function validatePluginEvent(input: unknown): PluginEvent {
  if (!isRecord(input)) fail('event must be a JSON object')
  if (input.protocolVersion !== undefined) fail('unexpected property "protocolVersion"', { key: 'protocolVersion' })
  if (typeof input.type !== 'string') fail('"type" must be a string')
  switch (input.type) {
    case 'job.accepted': {
      validateJobEventBase(input, ['sessionId'], ['sessionId'])
      text(input.sessionId, 'sessionId', 1, 128)
      return input as unknown as JobAcceptedEvent
    }
    case 'job.progress': {
      validateJobEventBase(input, ['text', 'percent'], ['text', 'seq'])
      text(input.text, 'text', 1, 500)
      if (input.percent !== undefined && (typeof input.percent !== 'number' || input.percent < 0 || input.percent > 100)) fail('"percent" must be between 0 and 100')
      return input as unknown as JobProgressEvent
    }
    case 'job.activity': {
      validateJobEventBase(input, ['kind', 'label', 'sessionId', 'requestId', 'resetAt'], ['kind', 'label', 'seq'])
      if (!['tool', 'subagent', 'model', 'steer.received', 'quota.parked', 'quota.resumed'].includes(String(input.kind))) fail('"kind" must be tool, subagent, model, steer.received, quota.parked, or quota.resumed')
      text(input.label, 'label', 1, 200)
      optionalText(input.sessionId, 'sessionId', 128)
      optionalText(input.requestId, 'requestId', 128)
      if (input.resetAt !== undefined && (typeof input.resetAt !== 'number' || !Number.isFinite(input.resetAt) || input.resetAt < 0)) fail('"resetAt" must be a non-negative number')
      return input as unknown as JobActivityEvent
    }
    case 'ask.open':
      return validateAskOpen(input)
    case 'ask.closed':
      return validateAskClosed(input)
    case 'job.result':
      return validateJobResult(input)
    case 'status':
      return validateStatus(input)
    case 'embed.changed':
      return validateEmbedChanged(input)
    case 'session.changed':
      return validateSessionChanged(input)
    default:
      fail(`unknown event type "${input.type}"`)
  }
}

/**
 * Validate one `session.changed` stream event (PROVISIONAL, doc 120 C1).
 * @param input - decoded event value.
 * @returns the typed event.
 * @throws ProtocolError when the event violates the shape.
 */
export function validateSessionChanged(input: Record<string, unknown>): SessionChangedEvent {
  keys(input, ['type', 'seq', 'alias', 'sessionId', 'requestId', 'created', 'status', 'settlement', 'answer', 'error', 'at'],
    ['type', 'seq', 'alias', 'status', 'settlement', 'at'])
  integer(input.seq, 'seq', 0)
  text(input.alias, 'alias', 1, 128)
  optionalText(input.sessionId, 'sessionId', 128)
  optionalText(input.requestId, 'requestId', 264)
  if (input.created !== undefined) bool(input.created, 'created')
  text(input.status, 'status', 1, 64)
  text(input.settlement, 'settlement', 1, 64)
  optionalText(input.answer, 'answer', 4000)
  if (input.error !== undefined) {
    if (!isRecord(input.error)) fail('"error" must be an object')
    keys(input.error, ['code', 'message'], ['code', 'message'])
    text(input.error.code, 'error.code', 1, 64)
    text(input.error.message, 'error.message', 1, 1000)
  }
  dateTime(input.at, 'at')
  return input as unknown as SessionChangedEvent
}

/** Validate one status snapshot (status.get reply and periodic event). */
export function validateStatus(input: unknown): StatusEvent {
  if (!isRecord(input)) fail('status must be a JSON object')
  keys(input, ['type', 'pluginVersion', 'protocolVersion', 'orchestrator', 'queued', 'running', 'openAsks', 'subagents', 'routes', 'usage', 'lastError', 'mcp', 'notes', 'embed', 'capabilities', 'limits', 'protocolExtensions'],
    ['type', 'pluginVersion', 'protocolVersion', 'orchestrator', 'queued', 'running', 'openAsks', 'subagents', 'routes', 'usage'])
  if (input.type !== 'status') fail('"type" must be "status"')
  text(input.pluginVersion, 'pluginVersion', 1, 64)
  if (input.protocolVersion !== PROTOCOL_VERSION) fail('"protocolVersion" is not "1"')
  if (!isRecord(input.orchestrator)) fail('"orchestrator" must be an object')
  keys(input.orchestrator, ['sessionId', 'state'], ['sessionId', 'state'])
  optionalText(input.orchestrator.sessionId, 'orchestrator.sessionId', 128)
  if (!['idle', 'busy', 'starting', 'stopped'].includes(String(input.orchestrator.state))) fail('"orchestrator.state" is not known')
  for (const field of ['queued', 'running'] as const) {
    const rows = input[field]
    if (!Array.isArray(rows) || rows.length > 64) fail(`"${field}" must be an array of at most 64`)
    for (const row of rows) {
      if (!isRecord(row)) fail(`"${field}[]" must be an object`)
      keys(row, ['jobId', 'fence', 'goal', 'sessionId'], ['jobId', 'fence'])
      jobId(row.jobId)
      fence(row.fence)
      optionalText(row.goal, `${field}[].goal`, 200)
      optionalText(row.sessionId, `${field}[].sessionId`, 128)
    }
  }
  if (!Array.isArray(input.openAsks) || input.openAsks.length > 64) fail('"openAsks" must be an array of at most 64')
  for (const row of input.openAsks) {
    if (!isRecord(row)) fail('"openAsks[]" must be an object')
    keys(row, ['askId', 'jobId', 'kind', 'expiresAt'], ['askId', 'jobId', 'kind', 'expiresAt'])
    askId(row.askId)
    jobId(row.jobId)
    if (row.kind !== 'approval' && row.kind !== 'question') fail('"openAsks[].kind" must be approval or question')
    dateTime(row.expiresAt, 'openAsks[].expiresAt')
  }
  if (!Array.isArray(input.subagents) || input.subagents.length > 64) fail('"subagents" must be an array of at most 64')
  for (const row of input.subagents) {
    if (!isRecord(row)) fail('"subagents[]" must be an object')
    keys(row, ['id', 'role', 'jobId'], ['id', 'role', 'jobId'])
    text(row.id, 'subagents[].id', 1, 128)
    text(row.role, 'subagents[].role', 1, 64)
    jobId(row.jobId)
  }
  if (!isRecord(input.routes)) fail('"routes" must be an object')
  keys(input.routes, ['orchestrator', 'subagents'], ['orchestrator', 'subagents'])
  optionalText(input.routes.orchestrator, 'routes.orchestrator', 128)
  optionalText(input.routes.subagents, 'routes.subagents', 128)
  if (!Array.isArray(input.usage) || input.usage.length > 64) fail('"usage" must be an array of at most 64')
  for (const row of input.usage) {
    if (!isRecord(row)) fail('"usage[]" must be an object')
    keys(row, ['jobId', 'tokens', 'cost'], ['jobId', 'tokens'])
    jobId(row.jobId)
    integer(row.tokens, 'usage[].tokens', 0)
  }
  if (input.lastError !== undefined) {
    if (!isRecord(input.lastError)) fail('"lastError" must be an object')
    keys(input.lastError, ['code', 'message'], ['code', 'message'])
    text(input.lastError.code, 'lastError.code', 1, 64)
    optionalText(input.lastError.message, 'lastError.message', 500)
  }
  if (input.notes !== undefined && !['available', 'unavailable', 'disabled'].includes(String(input.notes))) fail('"notes" must be available, unavailable, or disabled')
  if (input.mcp !== undefined) validateMcpStatus(input.mcp)
  if (input.embed !== undefined) validateEmbedStatus(input.embed)
  if (input.capabilities !== undefined) validateCapabilityManifest(input.capabilities)
  if (input.limits !== undefined) {
    if (!isRecord(input.limits)) fail('"limits" must be an object')
    keys(input.limits, ['goalMaxChars', 'unit'], ['goalMaxChars', 'unit'])
    integer(input.limits.goalMaxChars, 'limits.goalMaxChars', 1, 1_000_000)
    if (input.limits.unit !== 'characters') fail('"limits.unit" must be "characters"')
  }
  if (input.protocolExtensions !== undefined) {
    if (!isRecord(input.protocolExtensions)) fail('"protocolExtensions" must be an object')
    const entries = Object.entries(input.protocolExtensions)
    if (entries.length > 64) fail('"protocolExtensions" has too many keys')
    for (const [name, enabled] of entries) {
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(name)) fail('"protocolExtensions" has an invalid key')
      bool(enabled, `protocolExtensions.${name}`)
    }
  }
  return input as unknown as StatusEvent
}

/** Validate trace completeness metadata carried on job.result. */
export function validateTraceCompleteness(input: unknown): void {
  if (!isRecord(input)) fail('"traceCompleteness" must be an object')
  keys(input, ['totalSeen', 'dropped', 'pending', 'returned', 'complete', 'coverage'],
    ['totalSeen', 'dropped', 'pending', 'returned', 'complete', 'coverage'])
  integer(input.totalSeen, 'traceCompleteness.totalSeen', 0)
  integer(input.dropped, 'traceCompleteness.dropped', 0)
  integer(input.pending, 'traceCompleteness.pending', 0)
  integer(input.returned, 'traceCompleteness.returned', 0)
  bool(input.complete, 'traceCompleteness.complete')
  if (typeof input.coverage !== 'number' || !Number.isFinite(input.coverage) || input.coverage < 0 || input.coverage > 1) {
    fail('"traceCompleteness.coverage" must be a number between 0 and 1')
  }
}

function validateStringList(value: unknown, name: string, maxItems: number, maxLength: number): void {
  stringArray(value, name, maxItems, maxLength)
}

/**
 * Validate one effective capability manifest (PROVISIONAL, lane w116) — the
 * `capabilities.get` reply and the optional `status.capabilities` extension.
 * @param input - decoded manifest value.
 * @returns the typed manifest.
 */
export function validateCapabilityManifest(input: unknown): CapabilityManifest {
  if (!isRecord(input)) fail('"capabilities" must be an object')
  keys(input, ['schemaVersion', 'revision', 'generatedAt', 'seat', 'preset', 'role', 'host', 'model', 'workspace', 'permissions', 'budgets', 'groups', 'mcp', 'skills', 'skillDetails', 'tools', 'protocol'],
    ['schemaVersion', 'revision', 'generatedAt', 'seat', 'preset', 'role', 'host', 'model', 'workspace', 'permissions', 'budgets', 'groups', 'mcp', 'skills', 'tools', 'protocol'])
  if (input.schemaVersion !== 1) fail('"capabilities.schemaVersion" must be 1')
  if (!SHA256.test(String(input.revision))) fail('"capabilities.revision" must be a sha256 hex digest')
  dateTime(input.generatedAt, 'capabilities.generatedAt')
  text(input.seat, 'capabilities.seat', 1, 128)
  text(input.preset, 'capabilities.preset', 1, 128)
  text(input.role, 'capabilities.role', 1, 128)
  if (!isRecord(input.host)) fail('"capabilities.host" must be an object')
  keys(input.host, ['hostname', 'role', 'platform', 'arch', 'runtime', 'source'], ['hostname', 'role', 'platform', 'arch', 'runtime', 'source'])
  if (input.host.hostname !== null) text(input.host.hostname, 'capabilities.host.hostname', 1, 253)
  if (input.host.role !== 'worker-host') fail('"capabilities.host.role" must be "worker-host"')
  text(input.host.platform, 'capabilities.host.platform', 1, 64)
  text(input.host.arch, 'capabilities.host.arch', 1, 64)
  text(input.host.runtime, 'capabilities.host.runtime', 0, 64)
  if (input.host.source !== 'process') fail('"capabilities.host.source" must be "process"')
  if (!isRecord(input.model)) fail('"capabilities.model" must be an object')
  keys(input.model, ['route', 'group', 'subagents', 'allowedRoutes', 'hubRouteOverride'], ['route', 'group', 'subagents', 'allowedRoutes', 'hubRouteOverride'])
  text(input.model.route, 'capabilities.model.route', 0, 256)
  if (input.model.group !== null) text(input.model.group, 'capabilities.model.group', 1, 128)
  text(input.model.subagents, 'capabilities.model.subagents', 0, 128)
  validateStringList(input.model.allowedRoutes, 'capabilities.model.allowedRoutes', 64, 256)
  bool(input.model.hubRouteOverride, 'capabilities.model.hubRouteOverride')
  if (!isRecord(input.workspace)) fail('"capabilities.workspace" must be an object')
  keys(input.workspace, ['cwd', 'allowedRoots'], ['cwd', 'allowedRoots'])
  text(input.workspace.cwd, 'capabilities.workspace.cwd', 0, 4096)
  validateStringList(input.workspace.allowedRoots, 'capabilities.workspace.allowedRoots', 32, 4096)
  if (!isRecord(input.permissions)) fail('"capabilities.permissions" must be an object')
  keys(input.permissions, ['mode', 'writableWorkspaces', 'restrictedActions', 'peer'], ['mode', 'writableWorkspaces', 'restrictedActions', 'peer'])
  if (input.permissions.mode !== 'full-access' && input.permissions.mode !== 'approval') fail('"capabilities.permissions.mode" is not known')
  validateStringList(input.permissions.writableWorkspaces, 'capabilities.permissions.writableWorkspaces', 32, 4096)
  validateStringList(input.permissions.restrictedActions, 'capabilities.permissions.restrictedActions', 64, 256)
  if (!isRecord(input.permissions.peer)) fail('"capabilities.permissions.peer" must be an object')
  keys(input.permissions.peer, ['allowedDevices', 'allowedWorkspaces', 'allowDestructive'], ['allowedDevices', 'allowedWorkspaces', 'allowDestructive'])
  validateStringList(input.permissions.peer.allowedDevices, 'capabilities.permissions.peer.allowedDevices', 64, 128)
  validateStringList(input.permissions.peer.allowedWorkspaces, 'capabilities.permissions.peer.allowedWorkspaces', 32, 4096)
  bool(input.permissions.peer.allowDestructive, 'capabilities.permissions.peer.allowDestructive')
  if (!isRecord(input.budgets)) fail('"capabilities.budgets" must be an object')
  keys(input.budgets, ['goalMaxChars', 'goalMaxUnits', 'limits'], ['goalMaxChars', 'goalMaxUnits', 'limits'])
  integer(input.budgets.goalMaxChars, 'capabilities.budgets.goalMaxChars', 1, 1_000_000)
  if (input.budgets.goalMaxUnits !== 'characters') fail('"capabilities.budgets.goalMaxUnits" must be "characters"')
  if (!isRecord(input.budgets.limits)) fail('"capabilities.budgets.limits" must be an object')
  keys(input.budgets.limits, ['defaultTokens', 'defaultWallMs', 'defaultToolCalls', 'maxTokens', 'maxWallMs', 'maxToolCalls'],
    ['defaultTokens', 'defaultWallMs', 'defaultToolCalls', 'maxTokens', 'maxWallMs', 'maxToolCalls'])
  for (const key of ['defaultTokens', 'defaultWallMs', 'defaultToolCalls', 'maxTokens', 'maxWallMs', 'maxToolCalls'] as const) {
    integer(input.budgets.limits[key], `capabilities.budgets.limits.${key}`, 0, 1_000_000_000)
  }
  if (!isRecord(input.groups)) fail('"capabilities.groups" must be an object')
  keys(input.groups, ['seat', 'attached', 'active', 'available', 'rows'], ['seat', 'attached', 'active', 'available'])
  text(input.groups.seat, 'capabilities.groups.seat', 1, 64)
  validateStringList(input.groups.attached, 'capabilities.groups.attached', 64, 128)
  validateStringList(input.groups.active, 'capabilities.groups.active', 64, 128)
  validateStringList(input.groups.available, 'capabilities.groups.available', 64, 128)
  if (input.groups.rows !== undefined) {
    if (!Array.isArray(input.groups.rows) || input.groups.rows.length > 256) fail('"capabilities.groups.rows" must be an array of at most 256')
    for (const row of input.groups.rows) {
      if (!isRecord(row)) fail('"capabilities.groups.rows[]" must be an object')
      keys(row, ['id', 'label', 'purpose', 'mode', 'enabled', 'attached', 'members'], ['id', 'label', 'purpose', 'mode', 'enabled', 'attached', 'members'])
      text(row.id, 'capabilities.groups.rows[].id', 1, 64)
      text(row.label, 'capabilities.groups.rows[].label', 0, 120)
      text(row.purpose, 'capabilities.groups.rows[].purpose', 0, 240)
      text(row.mode, 'capabilities.groups.rows[].mode', 1, 32)
      bool(row.enabled, 'capabilities.groups.rows[].enabled')
      bool(row.attached, 'capabilities.groups.rows[].attached')
      validateStringList(row.members, 'capabilities.groups.rows[].members', 512, 160)
    }
  }
  if (!isRecord(input.mcp)) fail('"capabilities.mcp" must be an object')
  keys(input.mcp, ['mounted', 'available', 'servers', 'notes', 'sessionTools'], ['mounted', 'available', 'servers', 'notes'])
  validateStringList(input.mcp.mounted, 'capabilities.mcp.mounted', 64, 128)
  validateStringList(input.mcp.available, 'capabilities.mcp.available', 64, 128)
  if (!Array.isArray(input.mcp.servers) || input.mcp.servers.length > 64) fail('"capabilities.mcp.servers" must be an array of at most 64')
  for (const server of input.mcp.servers) {
    if (!isRecord(server)) fail('"capabilities.mcp.servers[]" must be an object')
    keys(server, ['name', 'enabled', 'state', 'toolCount'], ['name', 'enabled', 'state'])
    text(server.name, 'capabilities.mcp.servers[].name', 1, 64)
    bool(server.enabled, 'capabilities.mcp.servers[].enabled')
    text(server.state, 'capabilities.mcp.servers[].state', 1, 64)
    if (server.toolCount !== undefined) integer(server.toolCount, 'capabilities.mcp.servers[].toolCount', 0)
  }
  if (!['available', 'unavailable', 'disabled'].includes(String(input.mcp.notes))) fail('"capabilities.mcp.notes" must be available, unavailable, or disabled')
  if (input.mcp.sessionTools !== undefined) validateStringList(input.mcp.sessionTools, 'capabilities.mcp.sessionTools', 512, 256)
  validateStringList(input.skills, 'capabilities.skills', 256, 128)
  if (input.skillDetails !== undefined) {
    if (!Array.isArray(input.skillDetails) || input.skillDetails.length > 256) fail('"capabilities.skillDetails" must be an array of at most 256')
    for (const skill of input.skillDetails) {
      if (!isRecord(skill)) fail('"capabilities.skillDetails[]" must be an object')
      keys(skill, ['name', 'description', 'path'], ['name', 'description', 'path'])
      text(skill.name, 'capabilities.skillDetails[].name', 1, 128)
      text(skill.description, 'capabilities.skillDetails[].description', 0, 1000)
      text(skill.path, 'capabilities.skillDetails[].path', 0, 2000)
    }
  }
  if (!isRecord(input.tools)) fail('"capabilities.tools" must be an object')
  keys(input.tools, ['persistent', 'persistentReadOnly', 'session', 'sessionReadOnly', 'total', 'sessionAvailable', 'entries'],
    ['persistent', 'persistentReadOnly', 'session', 'sessionReadOnly', 'total', 'sessionAvailable'])
  validateStringList(input.tools.persistent, 'capabilities.tools.persistent', 512, 160)
  validateStringList(input.tools.persistentReadOnly, 'capabilities.tools.persistentReadOnly', 512, 160)
  validateStringList(input.tools.session, 'capabilities.tools.session', 512, 160)
  validateStringList(input.tools.sessionReadOnly, 'capabilities.tools.sessionReadOnly', 512, 160)
  integer(input.tools.total, 'capabilities.tools.total', 0)
  bool(input.tools.sessionAvailable, 'capabilities.tools.sessionAvailable')
  if (input.tools.entries !== undefined) {
    if (!Array.isArray(input.tools.entries) || input.tools.entries.length > 1024) fail('"capabilities.tools.entries" must be an array of at most 1024')
    for (const entry of input.tools.entries) {
      if (!isRecord(entry)) fail('"capabilities.tools.entries[]" must be an object')
      keys(entry, ['name', 'readOnly', 'lifetime', 'source', 'ref'], ['name', 'readOnly', 'lifetime', 'source', 'ref'])
      text(entry.name, 'capabilities.tools.entries[].name', 1, 160)
      bool(entry.readOnly, 'capabilities.tools.entries[].readOnly')
      if (entry.lifetime !== 'persistent' && entry.lifetime !== 'session') fail('"capabilities.tools.entries[].lifetime" must be persistent or session')
      text(entry.source, 'capabilities.tools.entries[].source', 1, 64)
      text(entry.ref, 'capabilities.tools.entries[].ref', 1, 64)
    }
  }
  if (!isRecord(input.protocol)) fail('"capabilities.protocol" must be an object')
  keys(input.protocol, ['version', 'targets', 'extensions', 'notesInjection', 'readMetadata', 'traceCompleteness', 'peer'],
    ['version', 'targets', 'extensions', 'notesInjection', 'readMetadata', 'traceCompleteness', 'peer'])
  if (input.protocol.version !== '1') fail('"capabilities.protocol.version" must be "1"')
  if (!Array.isArray(input.protocol.targets) || input.protocol.targets.length > 8) fail('"capabilities.protocol.targets" must be an array of at most 8')
  for (const target of input.protocol.targets) if (target !== 'harness') fail('"capabilities.protocol.targets[]" must be "harness"')
  if (!isRecord(input.protocol.extensions)) fail('"capabilities.protocol.extensions" must be an object')
  const extensionKeys = Object.entries(input.protocol.extensions)
  if (extensionKeys.length > 64) fail('"capabilities.protocol.extensions" has too many keys')
  for (const [name, state] of extensionKeys) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(name)) fail('"capabilities.protocol.extensions" has an invalid key')
    if (!isRecord(state)) fail(`"capabilities.protocol.extensions.${name}" must be an object`)
    keys(state, ['supported', 'enabled'], ['supported', 'enabled'])
    bool(state.supported, `capabilities.protocol.extensions.${name}.supported`)
    bool(state.enabled, `capabilities.protocol.extensions.${name}.enabled`)
  }
  if (!isRecord(input.protocol.notesInjection)) fail('"capabilities.protocol.notesInjection" must be an object')
  keys(input.protocol.notesInjection, ['version', 'enabled', 'availability'], ['version', 'enabled', 'availability'])
  integer(input.protocol.notesInjection.version, 'capabilities.protocol.notesInjection.version', 1)
  bool(input.protocol.notesInjection.enabled, 'capabilities.protocol.notesInjection.enabled')
  if (!['available', 'unavailable', 'disabled'].includes(String(input.protocol.notesInjection.availability))) fail('"capabilities.protocol.notesInjection.availability" is not known')
  bool(input.protocol.readMetadata, 'capabilities.protocol.readMetadata')
  bool(input.protocol.traceCompleteness, 'capabilities.protocol.traceCompleteness')
  if (!isRecord(input.protocol.peer)) fail('"capabilities.protocol.peer" must be an object')
  keys(input.protocol.peer, ['supported', 'attached', 'tools'], ['supported', 'attached', 'tools'])
  bool(input.protocol.peer.supported, 'capabilities.protocol.peer.supported')
  bool(input.protocol.peer.attached, 'capabilities.protocol.peer.attached')
  validateStringList(input.protocol.peer.tools, 'capabilities.protocol.peer.tools', 512, 160)
  return input as unknown as CapabilityManifest
}

/**
 * Validate one `capabilities.result` reply (PROVISIONAL, lane w116).
 * @param input - decoded reply value.
 * @returns the typed reply.
 */
export function validateCapabilitiesResult(input: unknown): CapabilitiesResult {
  if (!isRecord(input)) fail('capabilities.result must be a JSON object')
  keys(input, ['type', 'requestId', 'depth', 'capabilities'], ['type', 'requestId', 'depth', 'capabilities'])
  if (input.type !== 'capabilities.result') fail('"type" must be "capabilities.result"')
  requestId(input.requestId)
  integer(input.depth, 'depth', 1, 5)
  validateCapabilityManifest(input.capabilities)
  return input as unknown as CapabilitiesResult
}

/**
 * Validate the optional additive `mcp` status extension (status.schema.json).
 * Requests stay strict; only status admits this documented extension.
 * @param input - raw `status.mcp` value.
 */
function validateMcpStatus(input: unknown): void {
  if (!isRecord(input)) fail('"mcp" must be an object')
  keys(input, ['servers', 'sessions', 'notes'], ['servers', 'sessions'])
  if (input.notes !== undefined && !['available', 'unavailable', 'disabled'].includes(String(input.notes))) fail('"mcp.notes" must be available, unavailable, or disabled')
  if (!Array.isArray(input.servers) || input.servers.length > 64) fail('"mcp.servers" must be an array of at most 64')
  for (const row of input.servers) {
    if (!isRecord(row)) fail('"mcp.servers[]" must be an object')
    keys(row, ['name', 'enabled', 'state', 'toolCount', 'lastError', 'reason'], ['name', 'enabled', 'state'])
    text(row.name, 'mcp.servers[].name', 1, 64)
    if (typeof row.enabled !== 'boolean') fail('"mcp.servers[].enabled" must be a boolean')
    text(row.state, 'mcp.servers[].state', 1, 64)
    if (row.toolCount !== undefined) integer(row.toolCount, 'mcp.servers[].toolCount', 0)
    optionalText(row.lastError, 'mcp.servers[].lastError', 500)
    optionalText(row.reason, 'mcp.servers[].reason', 500)
  }
  if (!Array.isArray(input.sessions) || input.sessions.length > 64) fail('"mcp.sessions" must be an array of at most 64')
  for (const row of input.sessions) {
    if (!isRecord(row)) fail('"mcp.sessions[]" must be an object')
    keys(row, ['sessionId', 'tools', 'servers'], ['sessionId', 'tools', 'servers'])
    text(row.sessionId, 'mcp.sessions[].sessionId', 1, 128)
    toolList(row.tools, 'mcp.sessions[].tools')
    if (!Array.isArray(row.servers) || row.servers.length > 64) fail('"mcp.sessions[].servers" must be an array of at most 64')
    for (const server of row.servers) {
      if (!isRecord(server)) fail('"mcp.sessions[].servers[]" must be an object')
      keys(server, ['name', 'tools'], ['name', 'tools'])
      text(server.name, 'mcp.sessions[].servers[].name', 1, 64)
      toolList(server.tools, 'mcp.sessions[].servers[].tools')
    }
  }
}

function toolList(value: unknown, name: string): void {
  if (!Array.isArray(value) || value.length > 512) fail(`"${name}" must be an array of at most 512`)
  for (const tool of value) text(tool, `${name}[]`, 0, 256)
}

/** Validate one `job.inspection` reply (provisional v1 extension). */
export function validateInspection(input: unknown): JobInspection {
  if (!isRecord(input)) fail('inspection must be a JSON object')
  keys(input,
    ['type', 'requestId', 'jobId', 'fence', 'state', 'elapsedMs', 'currentStep', 'lastAssistantText', 'recentTools', 'subagents', 'usage', 'lastError'],
    ['type', 'requestId', 'jobId', 'fence', 'state', 'elapsedMs', 'currentStep', 'lastAssistantText', 'recentTools', 'subagents', 'usage', 'lastError'])
  if (input.type !== 'job.inspection') fail('"type" must be "job.inspection"')
  requestId(input.requestId)
  jobId(input.jobId)
  fence(input.fence)
  if (!['accepted', 'queued', 'running', 'waiting', 'done', 'failed', 'cancelled', 'budget', 'interrupted'].includes(String(input.state))) {
    fail('"state" is not a job state')
  }
  integer(input.elapsedMs, 'elapsedMs', 0)
  if (input.currentStep !== null) optionalText(input.currentStep, 'currentStep', 500)
  if (input.lastAssistantText !== null) optionalText(input.lastAssistantText, 'lastAssistantText', 8000)
  if (!Array.isArray(input.recentTools) || input.recentTools.length > 200) fail('"recentTools" must be an array of at most 200')
  for (const row of input.recentTools) {
    if (!isRecord(row)) fail('"recentTools[]" must be an object')
    keys(row, ['name', 'summary', 'status', 'durationMs'], ['name', 'summary', 'status', 'durationMs'])
    text(row.name, 'recentTools[].name', 1, 160)
    optionalText(row.summary, 'recentTools[].summary', 200)
    if (!['ok', 'error', 'running'].includes(String(row.status))) fail('"recentTools[].status" must be ok, error, or running')
    integer(row.durationMs, 'recentTools[].durationMs', 0)
  }
  if (!Array.isArray(input.subagents) || input.subagents.length > 200) fail('"subagents" must be an array of at most 200')
  for (const row of input.subagents) {
    if (!isRecord(row)) fail('"subagents[]" must be an object')
    keys(row, ['role', 'state', 'task'], ['role', 'state', 'task'])
    text(row.role, 'subagents[].role', 1, 96)
    text(row.state, 'subagents[].state', 1, 64)
    optionalText(row.task, 'subagents[].task', 500)
  }
  if (!isRecord(input.usage)) fail('"usage" must be an object')
  keys(input.usage, ['tokens', 'toolCalls'], ['tokens', 'toolCalls'])
  integer(input.usage.tokens, 'usage.tokens', 0)
  integer(input.usage.toolCalls, 'usage.toolCalls', 0)
  if (input.lastError !== null) optionalText(input.lastError, 'lastError', 500)
  return input as unknown as JobInspection
}

/**
 * Validate one `tools.list.result` reply (provisional v1 extension, doc 113).
 * @param input - raw reply value.
 * @returns the typed reply.
 */
export function validateToolsListResult(input: unknown): ToolsListResult {
  if (!isRecord(input)) fail('tools.list.result must be a JSON object')
  keys(input, ['type', 'requestId', 'seat', 'tools'], ['type', 'requestId', 'seat', 'tools'])
  if (input.type !== 'tools.list.result') fail('"type" must be "tools.list.result"')
  requestId(input.requestId)
  if (input.seat !== 'jarvis') fail('"seat" must be "jarvis"')
  if (!Array.isArray(input.tools) || input.tools.length > 1024) fail('"tools" must be an array of at most 1024')
  for (const [index, row] of input.tools.entries()) {
    if (!isRecord(row)) fail(`"tools[${String(index)}]" must be an object`)
    keys(row, ['name', 'description', 'inputSchema', 'readOnly', 'readOnlyHint'], ['name', 'description', 'inputSchema'])
    text(row.name, 'tools[].name', 1, 160)
    text(row.description, 'tools[].description', 0, 4096)
    if (!isRecord(row.inputSchema)) fail('"tools[].inputSchema" must be an object')
    if (row.readOnly !== undefined) bool(row.readOnly, 'tools[].readOnly')
    if (row.readOnlyHint !== undefined) bool(row.readOnlyHint, 'tools[].readOnlyHint')
  }
  return input as unknown as ToolsListResult
}

/**
 * Validate one `tool.result` reply (provisional v1 extension, doc 113).
 * @param input - raw reply value.
 * @returns the typed reply.
 */
export function validateToolResult(input: unknown): ToolResultReply {
  if (!isRecord(input)) fail('tool.result must be a JSON object')
  keys(input,
    ['type', 'requestId', 'ok', 'isError', 'content', 'truncated', 'originalBytes', 'durationMs', 'usage', 'error', 'duplicate', 'jobId', 'automationId', 'runId'],
    ['type', 'requestId', 'ok', 'isError', 'content', 'truncated', 'originalBytes', 'durationMs'])
  if (input.type !== 'tool.result') fail('"type" must be "tool.result"')
  requestId(input.requestId)
  bool(input.ok, 'ok')
  bool(input.isError, 'isError')
  if (!Array.isArray(input.content) || input.content.length > 256) fail('"content" must be an array of at most 256')
  for (const [index, item] of input.content.entries()) {
    if (!isRecord(item)) fail(`"content[${String(index)}]" must be an object`)
    if (item.type === 'text') {
      keys(item, ['type', 'text'], ['type', 'text'])
      optionalText(item.text, 'content[].text', 262_144)
      if (typeof item.text !== 'string') fail('"content[].text" must be a string')
    } else if (item.type === 'image') {
      keys(item, ['type', 'attachmentId', 'path', 'mediaType', 'bytes', 'width', 'height', 'name'], ['type'])
      optionalText(item.attachmentId, 'content[].attachmentId', 128)
      optionalText(item.path, 'content[].path', 1024)
      optionalText(item.mediaType, 'content[].mediaType', 64)
      if (item.bytes !== undefined) integer(item.bytes, 'content[].bytes', 0)
      if (item.width !== undefined) integer(item.width, 'content[].width', 0)
      if (item.height !== undefined) integer(item.height, 'content[].height', 0)
      optionalText(item.name, 'content[].name', 200)
    } else {
      fail('"content[].type" must be "text" or "image"')
    }
  }
  bool(input.truncated, 'truncated')
  integer(input.originalBytes, 'originalBytes', 0)
  integer(input.durationMs, 'durationMs', 0)
  if (input.usage !== undefined && !isRecord(input.usage)) fail('"usage" must be an object')
  if (input.error !== undefined) {
    if (!isRecord(input.error)) fail('"error" must be an object')
    keys(input.error, ['code', 'message'], ['code', 'message'])
    text(input.error.code, 'error.code', 1, 64)
    text(input.error.message, 'error.message', 1, 1000)
  }
  if (input.duplicate !== undefined) bool(input.duplicate, 'duplicate')
  if (input.jobId !== undefined) jobId(input.jobId)
  optionalText(input.automationId, 'automationId', 128)
  optionalText(input.runId, 'runId', 128)
  return input as unknown as ToolResultReply
}

function validateEmbedFingerprint(value: unknown): EmbedFingerprint {
  if (!isRecord(value)) fail('"fingerprint" must be an object')
  keys(value,
    ['model', 'revision', 'artifactHash', 'quantization', 'dimensions', 'pooling', 'normalization', 'prompts', 'maxTokens', 'chunkerVersion'],
    ['model', 'revision', 'artifactHash', 'quantization', 'dimensions', 'pooling', 'normalization', 'prompts', 'maxTokens', 'chunkerVersion'])
  text(value.model, 'fingerprint.model', 1, 200)
  text(value.revision, 'fingerprint.revision', 0, 128)
  text(value.artifactHash, 'fingerprint.artifactHash', 0, 128)
  text(value.quantization, 'fingerprint.quantization', 1, 64)
  integer(value.dimensions, 'fingerprint.dimensions', 1, 65_536)
  if (value.pooling !== 'cls' && value.pooling !== 'mean') fail('"fingerprint.pooling" must be cls or mean')
  if (value.normalization !== 'l2' && value.normalization !== 'none') fail('"fingerprint.normalization" must be l2 or none')
  if (!isRecord(value.prompts)) fail('"fingerprint.prompts" must be an object')
  keys(value.prompts, ['query', 'doc'], ['query', 'doc'])
  text(value.prompts.query, 'fingerprint.prompts.query', 0, 2048)
  text(value.prompts.doc, 'fingerprint.prompts.doc', 0, 2048)
  integer(value.maxTokens, 'fingerprint.maxTokens', 1, 1_000_000)
  text(value.chunkerVersion, 'fingerprint.chunkerVersion', 1, 64)
  return value as unknown as EmbedFingerprint
}

/**
 * Validate an `embed-status` body or the `status.embed` extension.
 * @param input - raw status value.
 * @returns the typed status.
 */
export function validateEmbedStatus(input: unknown): EmbedStatus {
  if (!isRecord(input)) fail('embed status must be a JSON object')
  keys(input, ['ok', 'state', 'model', 'revision', 'fingerprint', 'dimensions', 'reason', 'lastCrashReason', 'crashCount', 'circuitOpenUntil', 'circuitUntil'], ['state', 'model'])
  if (input.ok !== undefined) bool(input.ok, 'ok')
  if (!['loaded', 'unloaded', 'loading', 'unavailable'].includes(String(input.state))) fail('"state" must be loaded, unloaded, loading, or unavailable')
  if (input.model !== null) text(input.model, 'model', 1, 200)
  if (input.revision !== undefined && input.revision !== null) text(input.revision, 'revision', 0, 128)
  if (input.fingerprint !== undefined && input.fingerprint !== null) validateEmbedFingerprint(input.fingerprint)
  if (input.dimensions !== undefined && input.dimensions !== null) integer(input.dimensions, 'dimensions', 1, 65_536)
  optionalText(input.reason, 'reason', 500)
  optionalText(input.lastCrashReason, 'lastCrashReason', 1000)
  if (input.crashCount !== undefined) integer(input.crashCount, 'crashCount', 0)
  if (input.circuitOpenUntil !== undefined) integer(input.circuitOpenUntil, 'circuitOpenUntil', 0)
  if (input.circuitUntil !== undefined) integer(input.circuitUntil, 'circuitUntil', 0)
  return input as unknown as EmbedStatus
}

/**
 * Validate a `POST /v1/embed` response body.
 * @param input - raw response value.
 * @returns the typed response.
 */
export function validateEmbedResponse(input: unknown): unknown {
  if (!isRecord(input)) fail('embed response must be a JSON object')
  keys(input, ['model', 'revision', 'fingerprint', 'dimensions', 'scale', 'encoding', 'vectors'],
    ['model', 'revision', 'fingerprint', 'dimensions', 'scale', 'encoding', 'vectors'])
  text(input.model, 'model', 1, 200)
  text(input.revision, 'revision', 0, 128)
  validateEmbedFingerprint(input.fingerprint)
  integer(input.dimensions, 'dimensions', 1, 65_536)
  if (typeof input.scale !== 'number' || !Number.isFinite(input.scale) || input.scale <= 0) fail('"scale" must be a positive number')
  if (input.encoding !== 'int8-base64' && input.encoding !== 'float') fail('"encoding" must be int8-base64 or float')
  if (!Array.isArray(input.vectors) || input.vectors.length < 1 || input.vectors.length > 16) fail('"vectors" must be an array of 1..16 vectors')
  const dims = (input.fingerprint as { dimensions: number }).dimensions
  for (const [index, vector] of input.vectors.entries()) {
    if (input.encoding === 'int8-base64') {
      const value = text(vector, `vectors[${String(index)}]`, 1, 131_072)
      if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) fail('"vectors[]" must be base64 for int8-base64 encoding')
    } else {
      if (!Array.isArray(vector) || vector.length !== dims) fail('"vectors[]" must be a float array matching dimensions')
      for (const component of vector) {
        if (typeof component !== 'number' || !Number.isFinite(component)) fail('"vectors[]" contains a non-finite number')
      }
    }
  }
  return input
}

/**
 * Validate one `embed.changed` stream event.
 * @param input - raw event value.
 * @returns the typed event.
 */
export function validateEmbedChanged(input: unknown): EmbedChangedEvent {
  if (!isRecord(input)) fail('embed.changed must be a JSON object')
  keys(input, ['type', 'model', 'revision', 'fingerprint', 'seq'], ['type', 'model', 'revision', 'fingerprint'])
  if (input.type !== 'embed.changed') fail('"type" must be "embed.changed"')
  text(input.model, 'model', 1, 200)
  text(input.revision, 'revision', 0, 128)
  validateEmbedFingerprint(input.fingerprint)
  if (input.seq !== undefined) integer(input.seq, 'seq', 1)
  return input as unknown as EmbedChangedEvent
}

/** Validate one coordinator acknowledgement. */
export function validateAck(input: unknown): Ack {
  if (!isRecord(input)) fail('ack must be a JSON object')
  keys(input, ['type', 'requestId', 'status', 'reason', 'jobId', 'fence'], ['type', 'requestId', 'status'])
  if (input.type !== 'ack') fail('"type" must be "ack"')
  requestId(input.requestId)
  if (!['accepted', 'duplicate', 'applied', 'rejected'].includes(String(input.status))) fail('"status" is not a known ack status')
  const reason = optionalText(input.reason, 'reason', 400)
  if (input.status === 'rejected' && (reason === undefined || reason.trim() === '')) fail('a rejected ack must say why')
  if (input.jobId !== undefined) jobId(input.jobId)
  if (input.fence !== undefined) fence(input.fence)
  return input as unknown as Ack
}

/** Validate one stream client frame (hub → plugin over the WebSocket). */
export function parseClientFrame(input: unknown): { readonly type: 'stream.ack'; readonly seq: number } | { readonly type: 'stream.hello'; readonly cursor?: number } {
  if (!isRecord(input)) fail('frame must be a JSON object')
  if (input.protocolVersion !== undefined) fail('unexpected property "protocolVersion"', { key: 'protocolVersion' })
  if (input.type === 'stream.ack') {
    keys(input, ['type', 'seq'], ['type', 'seq'])
    return { type: 'stream.ack', seq: integer(input.seq, 'seq', 0) }
  }
  if (input.type === 'stream.hello') {
    keys(input, ['type', 'cursor'], ['type'])
    return { type: 'stream.hello', ...input.cursor === undefined ? {} : { cursor: integer(input.cursor, 'cursor', 0) } }
  }
  fail(`unknown frame type "${String(input.type)}"`)
}

/**
 * Conformance dispatcher: validate one vector's `data` against the schema file
 * its wrapper names. Used by the plugin test suite against the hub's vectors.
 * @param schema - schema filename, e.g. `job-submit.schema.json`.
 * @param data - the vector payload.
 */
export function validateVector(schema: string, data: unknown): unknown {
  switch (schema) {
    case 'job-submit.schema.json':
    case 'job-steer.schema.json':
    case 'job-cancel.schema.json':
    case 'ask-answer.schema.json':
    case 'memory-add.schema.json':
    case 'memory-confirm.schema.json':
    case 'memory-rescind.schema.json':
    case 'status-get.schema.json':
    case 'tools-refresh.schema.json':
    case 'stream-ack.schema.json':
    case 'job-inspect.schema.json':
    case 'job-question.schema.json':
    case 'tools-list.schema.json':
    case 'tool-call.schema.json':
    case 'capabilities-get.schema.json': {
      const request = parseRequest(data)
      if (request.type === 'stream.ack') return request
      return request
    }
    case 'embed.schema.json': {
      try {
        return parseEmbedRequest(data)
      } catch (error) {
        if (error instanceof EmbedEndpointError) fail(error.message)
        throw error
      }
    }
    case 'embed-response.schema.json':
      return validateEmbedResponse(data)
    case 'embed-status.schema.json':
      return validateEmbedStatus(data)
    case 'tools-list-result.schema.json':
      return validateToolsListResult(data)
    case 'capabilities-result.schema.json':
      return validateCapabilitiesResult(data)
    case 'tool-result.schema.json':
      return validateToolResult(data)
    case 'embed-changed.schema.json':
      return validateEmbedChanged(data)
    case 'job-accepted.schema.json':
    case 'job-progress.schema.json':
    case 'job-activity.schema.json':
    case 'ask-open.schema.json':
    case 'ask-closed.schema.json':
    case 'job-result.schema.json':
      return validatePluginEvent(data)
    case 'status.schema.json':
      return validateStatus(data)
    case 'job-inspection.schema.json':
      return validateInspection(data)
    case 'ack.schema.json':
      return validateAck(data)
    default:
      fail(`unknown schema "${schema}"`)
  }
}

/** Kept for callers that validate a decoded request frame; canonical has no wrapper frames. */
export function validateStreamFrame(input: unknown): void {
  if (!isRecord(input)) fail('frame must be a JSON object')
  if (input.type === 'stream.ack') parseClientFrame(input)
  else validatePluginEvent(input)
}
