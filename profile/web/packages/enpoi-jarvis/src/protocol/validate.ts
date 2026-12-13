/**
 * Runtime validation for Jarvis protocol v1 requests.
 *
 * Mirrors `protocol/v1/schema/requests.schema.json`; unknown keys are rejected
 * so the contract cannot drift silently. Events are produced by this plugin,
 * so only their construction is typed; the stream handshake is validated here.
 */
import { PROTOCOL_VERSION, type HubRequest } from './types.ts'

/** One protocol refusal; `code` is stable and safe to branch on in the hub. */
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

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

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
  if (value.length < min) fail(`"${name}" is shorter than ${String(min)}`)
  if (value.length > max) fail(`"${name}" is longer than ${String(max)}`)
  return value
}

function integer(value: unknown, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) fail(`"${name}" must be a safe integer`)
  if (value < min) fail(`"${name}" must be at least ${String(min)}`)
  return value
}

function jobBase(value: Record<string, unknown>): { requestId: string; jobId: string; fence: number; sentAt?: number } {
  const requestId = text(value.requestId, 'requestId', 1, 256)
  const jobId = text(value.jobId, 'jobId', 1, 128)
  if (!JOB_ID.test(jobId)) fail('"jobId" has an invalid shape', { jobId })
  return {
    requestId,
    jobId,
    fence: integer(value.fence, 'fence', 0),
    ...value.sentAt === undefined ? {} : { sentAt: integer(value.sentAt, 'sentAt', 0) },
  }
}

function requestBase(value: Record<string, unknown>): { requestId: string; sentAt?: number } {
  return {
    requestId: text(value.requestId, 'requestId', 1, 256),
    ...value.sentAt === undefined ? {} : { sentAt: integer(value.sentAt, 'sentAt', 0) },
  }
}

function limits(value: unknown): { tokens?: number; wallMs?: number; toolCalls?: number } | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) fail('"limits" must be an object')
  keys(value, ['tokens', 'wallMs', 'toolCalls'], [])
  return {
    ...value.tokens === undefined ? {} : { tokens: integer(value.tokens, 'limits.tokens', 0) },
    ...value.wallMs === undefined ? {} : { wallMs: integer(value.wallMs, 'limits.wallMs', 0) },
    ...value.toolCalls === undefined ? {} : { toolCalls: integer(value.toolCalls, 'limits.toolCalls', 0) },
  }
}

function answer(value: unknown): 'allow-once' | 'deny' | { answers: { id: string; selected: string[]; custom?: string }[] } {
  if (value === 'allow-once' || value === 'deny') return value
  if (!isRecord(value)) fail('"answer" must be "allow-once", "deny", or an object')
  keys(value, ['answers'], ['answers'])
  if (!Array.isArray(value.answers) || value.answers.length === 0) fail('"answer.answers" must be a non-empty array')
  const answers = value.answers.map((entry: unknown, index: number) => {
    if (!isRecord(entry)) fail(`"answer.answers[${String(index)}]" must be an object`)
    keys(entry, ['id', 'selected', 'custom'], ['id', 'selected'])
    if (!Array.isArray(entry.selected) || entry.selected.length > 32) fail('"answer.answers[].selected" must be an array of at most 32')
    return {
      id: text(entry.id, 'answer.answers[].id', 1, 128),
      selected: entry.selected.map((item: unknown) => text(item, 'answer.answers[].selected[]', 0, 2000)),
      ...entry.custom === undefined ? {} : { custom: text(entry.custom, 'answer.answers[].custom', 0, 4000) },
    }
  })
  return { answers }
}

/**
 * Validate one decoded hub request.
 * @param input - parsed JSON value from `POST /v1/rpc`.
 * @returns the typed request.
 * @throws ProtocolError when the value violates protocol v1.
 */
export function parseRequest(input: unknown): HubRequest {
  if (!isRecord(input)) fail('request body must be a JSON object')
  if (input.protocolVersion !== PROTOCOL_VERSION) {
    throw new ProtocolError('protocol/version-skew', 'unsupported protocol version', { expected: PROTOCOL_VERSION, received: input.protocolVersion })
  }
  if (typeof input.type !== 'string') fail('"type" must be a string')
  switch (input.type) {
    case 'job.submit': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'jobId', 'fence', 'goal', 'context', 'limits', 'route', 'priority', 'sentAt'], ['type', 'protocolVersion', 'requestId', 'jobId', 'fence', 'goal'])
      return {
        type: 'job.submit', protocolVersion: PROTOCOL_VERSION, ...jobBase(input),
        goal: text(input.goal, 'goal', 1, 20000),
        ...input.context === undefined ? {} : { context: text(input.context, 'context', 0, 32000) },
        ...limits(input.limits) === undefined ? {} : { limits: limits(input.limits)! },
        ...input.route === undefined ? {} : { route: text(input.route, 'route', 1, 256) },
        ...input.priority === undefined ? {} : { priority: integer(input.priority, 'priority', 0) <= 100 ? integer(input.priority, 'priority', 0) : fail('"priority" must be at most 100') },
      }
    }
    case 'job.steer': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'jobId', 'fence', 'text', 'sentAt'], ['type', 'protocolVersion', 'requestId', 'jobId', 'fence', 'text'])
      return { type: 'job.steer', protocolVersion: PROTOCOL_VERSION, ...jobBase(input), text: text(input.text, 'text', 1, 20000) }
    }
    case 'job.cancel': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'jobId', 'fence', 'reason', 'sentAt'], ['type', 'protocolVersion', 'requestId', 'jobId', 'fence'])
      return {
        type: 'job.cancel', protocolVersion: PROTOCOL_VERSION, ...jobBase(input),
        ...input.reason === undefined ? {} : { reason: text(input.reason, 'reason', 0, 2000) },
      }
    }
    case 'ask.answer': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'askId', 'jobId', 'fence', 'answer', 'answeredBy', 'sentAt'], ['type', 'protocolVersion', 'requestId', 'askId', 'jobId', 'fence', 'answer', 'answeredBy'])
      if (input.answeredBy !== 'operator' && input.answeredBy !== 'fast-agent') fail('"answeredBy" must be "operator" or "fast-agent"')
      return {
        type: 'ask.answer', protocolVersion: PROTOCOL_VERSION,
        ...jobBase(input),
        askId: text(input.askId, 'askId', 1, 128),
        answer: answer(input.answer),
        answeredBy: input.answeredBy,
      }
    }
    case 'memory.add': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'fact', 'category', 'tags', 'reason', 'sentAt'], ['type', 'protocolVersion', 'requestId', 'fact'])
      return {
        type: 'memory.add', protocolVersion: PROTOCOL_VERSION, ...requestBase(input),
        fact: text(input.fact, 'fact', 1, 400),
        ...input.category === undefined ? {} : { category: text(input.category, 'category', 0, 32) },
        ...input.tags === undefined ? {} : { tags: text(input.tags, 'tags', 0, 256) },
        ...input.reason === undefined ? {} : { reason: text(input.reason, 'reason', 0, 2000) },
      }
    }
    case 'memory.confirm':
    case 'memory.rescind': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'factId', 'reason', 'sentAt'], ['type', 'protocolVersion', 'requestId', 'factId'])
      return {
        type: input.type, protocolVersion: PROTOCOL_VERSION, ...requestBase(input),
        factId: text(input.factId, 'factId', 1, 128),
        ...input.reason === undefined ? {} : { reason: text(input.reason, 'reason', 0, 2000) },
      }
    }
    case 'status.get': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'sentAt'], ['type', 'protocolVersion', 'requestId'])
      return { type: 'status.get', protocolVersion: PROTOCOL_VERSION, ...requestBase(input) }
    }
    case 'stream.ack': {
      keys(input, ['type', 'protocolVersion', 'requestId', 'ackSeq', 'sentAt'], ['type', 'protocolVersion', 'ackSeq'])
      return {
        type: 'stream.ack', protocolVersion: PROTOCOL_VERSION,
        ...input.requestId === undefined ? {} : { requestId: text(input.requestId, 'requestId', 1, 256) },
        ackSeq: integer(input.ackSeq, 'ackSeq', 0),
        ...input.sentAt === undefined ? {} : { sentAt: integer(input.sentAt, 'sentAt', 0) },
      }
    }
    default:
      fail(`unknown message type "${input.type}"`, { type: input.type })
  }
}

/** Parsed WebSocket client frame this plugin understands. */
export type ClientFrame =
  | { readonly type: 'stream.hello'; readonly protocolVersion: '1'; readonly cursor?: number }
  | { readonly type: 'stream.ack'; readonly protocolVersion: '1'; readonly ackSeq: number }

/**
 * Validate one decoded WebSocket frame from the hub.
 * @param input - parsed JSON frame.
 * @returns the typed frame.
 * @throws ProtocolError when the frame is not protocol v1.
 */
export function parseClientFrame(input: unknown): ClientFrame {
  if (!isRecord(input)) fail('frame must be a JSON object')
  if (input.protocolVersion !== PROTOCOL_VERSION) throw new ProtocolError('protocol/version-skew', 'unsupported protocol version')
  if (input.type === 'stream.hello') {
    keys(input, ['type', 'protocolVersion', 'cursor', 'sentAt'], ['type', 'protocolVersion'])
    return {
      type: 'stream.hello', protocolVersion: PROTOCOL_VERSION,
      ...input.cursor === undefined ? {} : { cursor: integer(input.cursor, 'cursor', 0) },
    }
  }
  if (input.type === 'stream.ack') {
    keys(input, ['type', 'protocolVersion', 'ackSeq', 'requestId', 'sentAt'], ['type', 'protocolVersion', 'ackSeq'])
    return { type: 'stream.ack', protocolVersion: PROTOCOL_VERSION, ackSeq: integer(input.ackSeq, 'ackSeq', 0) }
  }
  fail(`unknown frame type "${String(input.type)}"`)
}

function eventBase(value: Record<string, unknown>, required: readonly string[], allowed: readonly string[] = required): { seq: number; protocolVersion: '1' } {
  keys(value, ['type', 'protocolVersion', 'seq', 'occurredAt', ...allowed], ['type', 'protocolVersion', 'seq', ...required])
  return { seq: integer(value.seq, 'seq', 1), protocolVersion: PROTOCOL_VERSION }
}

/**
 * Validate one plugin event against protocol v1's event schema.
 * Used by the conformance vectors and the stream encoder; the plugin always
 * constructs typed events, so this is a guard rather than a parser.
 * @param input - decoded event value.
 * @returns the typed event.
 * @throws ProtocolError when the event violates v1.
 */
export function validatePluginEvent(input: unknown): import('./types.ts').PluginEvent {
  if (!isRecord(input)) fail('event must be a JSON object')
  if (input.protocolVersion !== PROTOCOL_VERSION) throw new ProtocolError('protocol/version-skew', 'unsupported protocol version')
  if (typeof input.type !== 'string') fail('"type" must be a string')
  const job = (required: readonly string[] = [], allowed: readonly string[] = required): void => {
    eventBase(input, ['jobId', 'fence', ...required], ['jobId', 'fence', ...allowed])
    text(input.jobId, 'jobId', 1, 128)
    integer(input.fence, 'fence', 0)
  }
  switch (input.type) {
    case 'job.accepted':
      job(['sessionId'])
      text(input.sessionId, 'sessionId', 1, 256)
      return input as unknown as import('./types.ts').PluginEvent
    case 'job.progress':
      job(['text'], ['text', 'percent'])
      text(input.text, 'text', 1, 2000)
      if (input.percent !== undefined) {
        if (typeof input.percent !== 'number' || input.percent < 0 || input.percent > 100) fail('"percent" must be between 0 and 100')
      }
      return input as unknown as import('./types.ts').PluginEvent
    case 'job.activity':
      job(['kind', 'label'], ['kind', 'label', 'sessionId'])
      if (input.kind !== 'tool' && input.kind !== 'subagent' && input.kind !== 'model') fail('"kind" must be tool, subagent, or model')
      text(input.label, 'label', 1, 500)
      return input as unknown as import('./types.ts').PluginEvent
    case 'ask.open':
      job(['askId', 'kind', 'text', 'expiresAt'], ['askId', 'kind', 'text', 'expiresAt', 'options', 'tool', 'effect'])
      text(input.askId, 'askId', 1, 128)
      if (input.kind !== 'approval' && input.kind !== 'question') fail('"kind" must be approval or question')
      text(input.text, 'text', 1, 8000)
      integer(input.expiresAt, 'expiresAt', 0)
      if (input.options !== undefined) {
        if (!Array.isArray(input.options) || input.options.length > 32) fail('"options" must be an array of at most 32')
        for (const option of input.options) {
          if (!isRecord(option)) fail('"options[]" must be an object')
          keys(option, ['id', 'label'], ['id', 'label'])
          text(option.id, 'options[].id', 1, 128)
          text(option.label, 'options[].label', 1, 2000)
        }
      }
      return input as unknown as import('./types.ts').PluginEvent
    case 'ask.closed':
      job(['askId', 'outcome', 'by'])
      text(input.askId, 'askId', 1, 128)
      if (!['allow-once', 'deny', 'answered', 'timeout', 'expired', 'cancelled'].includes(String(input.outcome))) fail('invalid ask outcome')
      if (!['operator', 'fast-agent', 'local', 'timeout', 'cancel'].includes(String(input.by))) fail('invalid ask closer')
      return input as unknown as import('./types.ts').PluginEvent
    case 'job.result':
      job(['status', 'summary'], ['status', 'summary', 'details', 'artifacts', 'usage', 'stopReason'])
      if (!['done', 'failed', 'cancelled', 'budget', 'interrupted'].includes(String(input.status))) fail('invalid result status')
      text(input.summary, 'summary', 1, 8000)
      return input as unknown as import('./types.ts').PluginEvent
    case 'status':
      eventBase(input, ['pluginVersion', 'orchestrator', 'queued', 'running', 'openAsks', 'activeSubagents', 'routes', 'usage', 'lastError'])
      if (!isRecord(input.orchestrator)) fail('"orchestrator" must be an object')
      if (!Array.isArray(input.queued) || !Array.isArray(input.running) || !Array.isArray(input.openAsks)) fail('status job/ask lists must be arrays')
      integer(input.activeSubagents, 'activeSubagents', 0)
      return input as unknown as import('./types.ts').PluginEvent
    default:
      fail(`unknown event type "${input.type}"`)
  }
}

/** Validate one WebSocket frame from either side. */
export function validateStreamFrame(input: unknown): void {
  if (!isRecord(input)) fail('frame must be a JSON object')
  if (input.protocolVersion !== PROTOCOL_VERSION) throw new ProtocolError('protocol/version-skew', 'unsupported protocol version')
  switch (input.type) {
    case 'stream.hello':
      keys(input, ['type', 'protocolVersion', 'cursor', 'sentAt'], ['type', 'protocolVersion'])
      if (input.cursor !== undefined) integer(input.cursor, 'cursor', 0)
      return
    case 'stream.ack':
      keys(input, ['type', 'protocolVersion', 'ackSeq', 'requestId', 'sentAt'], ['type', 'protocolVersion', 'ackSeq'])
      integer(input.ackSeq, 'ackSeq', 0)
      return
    case 'stream.ready':
      keys(input, ['type', 'protocolVersion', 'pluginVersion', 'cursor', 'sentAt'], ['type', 'protocolVersion', 'pluginVersion', 'cursor'])
      text(input.pluginVersion, 'pluginVersion', 0, 64)
      integer(input.cursor, 'cursor', 0)
      return
    case 'stream.event':
      keys(input, ['type', 'protocolVersion', 'event'], ['type', 'protocolVersion', 'event'])
      validatePluginEvent(input.event)
      return
    case 'stream.heartbeat':
      keys(input, ['type', 'protocolVersion', 'sentAt'], ['type', 'protocolVersion'])
      return
    default:
      fail(`unknown frame type "${String(input.type)}"`)
  }
}
