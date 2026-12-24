/**
 * Write-time lifecycle relationships shared by every session writer.
 *
 * The loader validates a stored artifact with
 * `packages/session/session-format-v3-to-v4/src/relationships.ts`: a step-owned
 * event must name the open turn and step, tool calls must follow their
 * advertised lifecycle, compaction brackets must match their owner, and a
 * compaction span must name the exact positional slice of the current surface.
 * Writers that skip those rules produce a log the loader refuses, so the append
 * surface runs the same checks before an event enters the log and fails closed.
 *
 * This module is deliberately dependency-free and browser-safe: the session
 * package cannot import a storage-format package. State is carried
 * incrementally, so an ordinary append costs O(1) and never scans the log or
 * the surface.
 *
 * @module @deepseek-ai/dsh-session/relationship-guard
 */

/** Event types the loader requires to belong to an open turn and step. */
const STEP_OWNED_TYPES: ReadonlySet<string> = new Set([
  'system/message',
  'developer/message',
  'assistant/attempt',
])

/** Events whose payload declares the surface span they shadow. */
const COMPACTION_SPAN_TYPES: ReadonlySet<string> = new Set([
  'compaction/summary',
  'compaction/prune',
])

/** Event types whose payload the loader interprets as a relationship record. */
const RELATIONSHIP_TYPES: ReadonlySet<string> = new Set([
  'system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result',
  'assistant/attempt', 'turn/start', 'turn/end', 'step/start', 'step/end',
  'tool/call', 'request/header', 'request/context', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch',
  'llm/retry', 'llm/retry-started', 'session/title', 'session/title-llm-request', 'command/run',
  'command/done', 'compaction/start', 'compaction/summary', 'compaction/end', 'compaction/prune',
  'session/end-seed',
])

/** One advertised tool call awaiting its start and result. */
export interface SessionToolState {
  /** Advertised tool name. */
  readonly name: unknown
  /** Advertised raw arguments string. */
  readonly arguments: unknown
  /** Whether the matching `tool/call` start was recorded. */
  readonly started: boolean
}

/** One open compaction bracket. */
export interface SessionCompactionState {
  /** Durable compaction identity. */
  readonly id: string
  /** Optional initiating command identity. */
  readonly command: unknown
  /** Owning turn number, or null for a standalone between-turns compaction. */
  readonly turn: number | null
  /** Seq of the opening `compaction/start`. */
  readonly seq: number
  /** Whether one `compaction/summary` was recorded. */
  readonly summarized: boolean
}

/** One scheduled retry attempt retained for policy-chain validation. */
export interface SessionRetryState {
  /** Retry chain identity. */
  readonly retryId: string
  /** One-based attempt number within the policy chain. */
  readonly retry: number
  /** Turn coordinate. */
  readonly turn: unknown
  /** Step coordinate. */
  readonly step: unknown
  /** Provider coordinate. */
  readonly provider: unknown
  /** Policy-chain key. */
  readonly policyKey: unknown
}

/** Ownership coordinates the guard carries between events. */
export interface SessionRelationshipState {
  /** Open turn number, or null between turns. */
  readonly turn: number | null
  /** Open step number, or null between steps. */
  readonly step: number | null
  /** Next turn number the loader expects. */
  readonly nextTurn: number
  /** Next step number the loader expects. */
  readonly nextStep: number
  /** Provider of the latest request/header, or undefined before one. */
  readonly provider: unknown
  /** Advertised tool calls still awaiting a result in the open step. */
  readonly tools: ReadonlyMap<string, SessionToolState>
  /** Open compaction bracket, or undefined between compactions. */
  readonly compaction: SessionCompactionState | undefined
  /** Scheduled retry attempts retained for policy-chain validation. */
  readonly retries: readonly SessionRetryState[]
  /** Retry attempts already started, keyed by retryId and attempt. */
  readonly startedRetries: ReadonlySet<string>
}

/** Structural event shape accepted by the guard. */
export interface SessionRelationshipEvent {
  /** Event type. */
  readonly type: string
  /** Event sequence number. */
  readonly seq: number
  /** Event payload. */
  readonly data?: unknown
  /** Surface operation marker, when present. */
  readonly surfaceOp?: unknown
  /** Cited source event sequences, when present. */
  readonly sourceEventSeqs?: unknown
}

const EMPTY_TOOLS: ReadonlyMap<string, SessionToolState> = new Map()
const EMPTY_RETRIES: readonly SessionRetryState[] = Object.freeze([])
const EMPTY_STARTED_RETRIES: ReadonlySet<string> = new Set()

/** State before any event has been observed. */
export const INITIAL_SESSION_RELATIONSHIP_STATE: SessionRelationshipState = Object.freeze({
  turn: null,
  step: null,
  nextTurn: 1,
  nextStep: 1,
  provider: undefined,
  tools: EMPTY_TOOLS,
  compaction: undefined,
  retries: EMPTY_RETRIES,
  startedRetries: EMPTY_STARTED_RETRIES,
})

/**
 * Precompute the compaction starts a later `session/end-seed` orphans, matching
 * the loader's whole-artifact scan. Live appends have no future end-seed, so
 * they pass no set and keep the strict turn-boundary check.
 * @param events - complete event sequence in log order.
 * @returns seqs of `compaction/start` events orphaned by a later `session/end-seed`.
 */
export function orphanCompactionSeqs(
  events: readonly { readonly type: string; readonly seq: number }[],
): ReadonlySet<number> {
  const orphaned = new Set<number>()
  let start: number | undefined
  for (const event of events) {
    if (event.type === 'compaction/start') start = event.seq
    else if (event.type === 'compaction/end') start = undefined
    else if (event.type === 'session/end-seed') {
      if (start !== undefined) orphaned.add(start)
      start = undefined
    }
  }
  return orphaned
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/** Validate a durable event sequence with the wording the compaction validator uses. */
function countEventSeq(value: unknown, subject: string): number {
  if (!isCount(value)) {
    throw new Error(`${subject} must be a non-negative safe integer event seq`)
  }
  return value
}

function requireStep(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
  data: Record<string, unknown>,
  validate: boolean,
): void {
  if (state.turn === null || state.step === null
    || data['turn'] !== state.turn || data['step'] !== state.step) {
    if (validate) {
      throw new Error(`session event "${event.type}" at seq ${String(event.seq)} does not match an open turn and step`)
    }
  }
}

function closeTools(state: SessionRelationshipState, type: string, validate: boolean): void {
  if (state.tools.size !== 0 && validate) {
    throw new Error(`${type} leaves unresolved tool call ${String(state.tools.keys().next().value)}`)
  }
}

function notStartedRepair(
  event: SessionRelationshipEvent,
  data: Record<string, unknown>,
  message: Record<string, unknown>,
  callId: string,
): boolean {
  const error = isRecord(data['error']) ? data['error'] : undefined
  if (error?.['name'] !== 'ToolNotStartedError' || error['code'] !== 'TOOL_NOT_STARTED'
    || message['isError'] !== true || event.sourceEventSeqs !== undefined) return false
  const id = message['id']
  if (typeof id !== 'string' || id.length === 0) return false
  // Fork-specific fields and identity are checked by assertV4ForkResult before relationships.
  if (id.startsWith(`forked-tool-result-${callId}-`)) return true
  const prefix = `interrupted-tool-result-${callId}-`
  const suffix = id.slice(prefix.length)
  const content = message['content']
  const block = Array.isArray(content) ? content[0] : undefined
  return id.startsWith(prefix) && /^(0|[1-9]\d*)$/.test(suffix) && Number.isSafeInteger(Number(suffix))
    && Array.isArray(content) && content.length === 1 && isRecord(block) && block['type'] === 'text'
    && block['text'] === 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.'
}

function applyToolEvent(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
  data: Record<string, unknown>,
  validate: boolean,
): SessionRelationshipState {
  const type = event.type
  // Compaction shortens old results between turns too. The loader skips the
  // step and tool lifecycle for a replacement tool/result; foldSurface already
  // requires the replaced row to be on the current surface.
  if (type === 'tool/result' && event.surfaceOp !== 'append') return state
  requireStep(state, event, data, validate)
  if (type === 'assistant/message') {
    const message = isRecord(data['message']) ? data['message'] : undefined
    const content = message?.['content']
    if (validate && (message === undefined || !Array.isArray(content))) {
      throw new Error('assistant/message requires a message with content')
    }
    if (!Array.isArray(content)) return state
    let tools: Map<string, SessionToolState> | undefined
    for (const value of content) {
      const block = isRecord(value) ? value : undefined
      if (validate && block === undefined) throw new Error('assistant content block requires an object')
      if (block?.['type'] !== 'tool-call') continue
      const id = block['id']
      if (validate && (typeof id !== 'string' || id.length === 0)) {
        throw new Error('tool call id requires a nonempty string')
      }
      if (typeof id !== 'string' || id.length === 0) continue
      const current = tools ?? state.tools
      if (current.has(id)) {
        if (validate) throw new Error(`assistant/message repeats advertised tool call ${id}`)
        continue
      }
      tools ??= new Map(state.tools)
      tools.set(id, { name: block['name'], arguments: block['arguments'], started: false })
    }
    return tools === undefined ? state : { ...state, tools }
  }
  if (type === 'tool/call') {
    const id = data['callId']
    if (validate && (typeof id !== 'string' || id.length === 0)) {
      throw new Error('tool call id requires a nonempty string')
    }
    if (typeof id !== 'string' || id.length === 0) return state
    const pending = state.tools.get(id)
    if (pending === undefined) {
      if (validate) throw new Error(`tool/call ${id} has no advertised tool lifecycle`)
      return state
    }
    if (pending.started || pending.name !== data['name'] || pending.arguments !== data['arguments']) {
      if (validate) throw new Error(`tool/call ${id} does not match one advertised tool call`)
      return state
    }
    const tools = new Map(state.tools)
    tools.set(id, { ...pending, started: true })
    return { ...state, tools }
  }
  const message = isRecord(data['message']) ? data['message'] : undefined
  if (validate && message === undefined) throw new Error('tool result message requires an object')
  const id = message?.['toolCallId']
  if (validate && (typeof id !== 'string' || id.length === 0)) {
    throw new Error('tool call id requires a nonempty string')
  }
  if (typeof id !== 'string' || id.length === 0) return state
  const pending = state.tools.get(id)
  if (pending === undefined) {
    if (validate) throw new Error(`tool/result ${id} has no advertised tool lifecycle`)
    return state
  }
  if (!pending.started && !notStartedRepair(event, data, message as Record<string, unknown>, id)) {
    if (validate) throw new Error(`tool/result ${id} is not the exact TOOL_NOT_STARTED repair`)
    return state
  }
  const tools = new Map(state.tools)
  tools.delete(id)
  return { ...state, tools }
}

function applyRetryEvent(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
  data: Record<string, unknown>,
  validate: boolean,
): SessionRelationshipState {
  const id = data['retryId']
  if (validate && (typeof id !== 'string' || id.length === 0)) {
    throw new Error('retryId requires a nonempty string')
  }
  if (typeof id !== 'string' || id.length === 0) return state
  const attempt = data['retry']
  if (validate && !isCount(attempt)) throw new Error('retry must be a non-negative safe integer')
  if (!isCount(attempt)) return state
  if (event.type === 'llm/retry-started') {
    const scheduled = state.retries.find(item => item.retryId === id && item.retry === attempt)
    if (scheduled === undefined) {
      if (validate) throw new Error('llm/retry-started pairs no prior scheduled attempt')
      return state
    }
    if (scheduled.turn !== data['turn'] || scheduled.step !== data['step']) {
      if (validate) throw new Error('llm/retry-started changes scheduled coordinates')
      return state
    }
    const key = JSON.stringify([id, attempt])
    if (state.startedRetries.has(key)) {
      if (validate) throw new Error('llm/retry-started repeats one scheduled attempt')
      return state
    }
    const startedRetries = new Set(state.startedRetries)
    startedRetries.add(key)
    return { ...state, startedRetries }
  }
  if (state.turn === null || data['turn'] !== state.turn || data['step'] !== (state.step ?? state.nextStep - 1)) {
    if (validate) throw new Error('llm/retry does not match the current turn and step')
    return state
  }
  if (data['provider'] !== state.provider) {
    if (validate) throw new Error('llm/retry provider does not match the open request/header')
    return state
  }
  const prior = state.retries.findLast(item =>
    item.turn === data['turn'] && item.step === data['step']
    && item.provider === data['provider'] && item.policyKey === data['policyKey'])
  if (attempt !== (prior === undefined ? 1 : prior.retry + 1)) {
    if (validate) throw new Error('llm/retry skips its policy attempt sequence')
    return state
  }
  if (prior === undefined ? state.retries.some(item => item.retryId === id) : prior.retryId !== id) {
    if (validate) throw new Error('llm/retry must keep one retryId per policy chain')
    return state
  }
  const retries = [...state.retries, {
    retryId: id,
    retry: attempt,
    turn: data['turn'],
    step: data['step'],
    provider: data['provider'],
    policyKey: data['policyKey'],
  }]
  return { ...state, retries }
}

function validateCompactionSpan(
  event: SessionRelationshipEvent,
  data: Record<string, unknown>,
  surface: readonly number[],
): void {
  const type = event.type
  const range = isRecord(data['shadowedRange']) ? data['shadowedRange'] : undefined
  const startSeq = countEventSeq(range?.['start'], `${type} shadowedRange.start`)
  const endSeq = countEventSeq(range?.['end'], `${type} shadowedRange.end`)
  const declared = data['shadowedSeqs']
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new Error(`${type} shadowedSeqs must be non-empty`)
  }
  const seqs = declared.map((seq, index) => countEventSeq(seq, `${type} shadowedSeqs[${index}]`))
  if (seqs[0] !== startSeq || seqs.at(-1) !== endSeq) {
    throw new Error(`${type} shadowedRange must match the first and last shadowedSeqs`)
  }
  const start = surface.indexOf(startSeq)
  const end = surface.indexOf(endSeq)
  if (startSeq >= event.seq || endSeq >= event.seq || start < 0 || end < start) {
    throw new Error(`${type} shadowed seqs must name an earlier current surface span`)
  }
  const expected = surface.slice(start, end + 1)
  if (expected.length !== seqs.length || expected.some((seq, index) => seq !== seqs[index])) {
    throw new Error(`${type} shadowedSeqs must list every node in the current surface span`)
  }
}

function applyCompactionEvent(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
  data: Record<string, unknown>,
  surface: readonly number[],
  validate: boolean,
): SessionRelationshipState {
  const type = event.type
  if (validate && COMPACTION_SPAN_TYPES.has(type)) validateCompactionSpan(event, data, surface)
  if (type === 'compaction/prune') return state
  if (type === 'compaction/start') {
    if (state.compaction !== undefined) {
      if (validate) throw new Error('compaction/start overlaps an open compaction')
      return state
    }
    const id = data['compactionId']
    if (validate && (typeof id !== 'string' || id.length === 0)) {
      throw new Error('compactionId requires a nonempty string')
    }
    if (typeof id !== 'string' || id.length === 0) return state
    const rawTurn = data['turn']
    let owner: number | null
    if (rawTurn === null) owner = null
    else if (isCount(rawTurn)) owner = rawTurn
    else {
      if (validate) throw new Error('compaction turn must be a non-negative safe integer or null')
      return state
    }
    if (owner !== state.turn) {
      if (validate) throw new Error('compaction/start does not match the open turn')
      return state
    }
    return {
      ...state,
      compaction: { id, command: data['sourceCommandId'], turn: owner, seq: event.seq, summarized: false },
    }
  }
  const current = state.compaction
  if (current === undefined || current.id !== data['compactionId'] || current.command !== data['sourceCommandId']) {
    if (validate) throw new Error(`${type} has no matching compaction/start`)
    return state
  }
  if (current.turn !== state.turn) {
    if (validate) throw new Error(`${type} does not match the open turn`)
    return state
  }
  if (type === 'compaction/summary') {
    if (current.summarized) {
      if (validate) throw new Error('compaction/summary repeats')
      return state
    }
    return { ...state, compaction: { ...current, summarized: true } }
  }
  if (data['turn'] !== current.turn) {
    if (validate) throw new Error('compaction/end changes its owner turn')
    return state
  }
  if (data['error'] === undefined && !current.summarized) {
    if (validate) throw new Error('successful compaction/end requires one summary')
    return state
  }
  return { ...state, compaction: undefined }
}

function applyRelationshipEvent(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
  surface: readonly number[],
  validate: boolean,
  orphanCompactions?: ReadonlySet<number>,
): SessionRelationshipState {
  const type = event.type
  if (!RELATIONSHIP_TYPES.has(type)) return state
  const data = isRecord(event.data) ? event.data : undefined
  if (data === undefined) {
    if (validate) throw new Error(`${type} requires an object`)
    return state
  }
  if (STEP_OWNED_TYPES.has(type)) requireStep(state, event, data, validate)
  if ((type === 'turn/start' || type === 'turn/end') && state.compaction !== undefined
    && orphanCompactions?.has(state.compaction.seq) !== true) {
    if (validate) throw new Error(`${type} crosses an open compaction`)
  }
  switch (type) {
    case 'turn/start': {
      const turn = data['turn']
      if (validate && (state.turn !== null || !isCount(turn) || turn !== state.nextTurn)) {
        throw new Error('turn/start does not open the expected turn')
      }
      const nextTurn = isCount(turn) ? turn : state.nextTurn
      return { ...state, turn: nextTurn, step: null, nextTurn, nextStep: 1, tools: EMPTY_TOOLS }
    }
    case 'turn/end': {
      if (validate) {
        if (state.turn === null || data['turn'] !== state.turn || state.step !== null) {
          throw new Error('turn/end does not match the open turn with no open step')
        }
        closeTools(state, type, validate)
      }
      const nextTurn = state.turn === null ? state.nextTurn : state.turn + 1
      return { ...state, turn: null, step: null, nextTurn, tools: EMPTY_TOOLS }
    }
    case 'step/start': {
      const step = data['step']
      if (validate && (state.turn === null || data['turn'] !== state.turn || state.step !== null
        || !isCount(step) || step !== state.nextStep)) {
        throw new Error('step/start does not match the open turn and next step')
      }
      const nextStep = isCount(step) ? step : state.nextStep
      return { ...state, step: nextStep, nextStep }
    }
    case 'step/end': {
      requireStep(state, event, data, validate)
      if (validate) closeTools(state, type, validate)
      const nextStep = state.step === null ? state.nextStep : state.step + 1
      return { ...state, step: null, nextStep, tools: EMPTY_TOOLS }
    }
    case 'assistant/message':
    case 'tool/call':
    case 'tool/result':
      return applyToolEvent(state, event, data, validate)
    case 'request/header': {
      if (state.turn === null && validate) throw new Error('request/header is outside an open turn')
      const header = isRecord(data['header']) ? data['header'] : undefined
      const config = isRecord(header?.['config']) ? header['config'] : undefined
      if (validate && (header === undefined || config === undefined)) {
        throw new Error('request/header requires an object header and config')
      }
      return { ...state, provider: config?.['provider'] }
    }
    case 'request/context':
      if (state.turn === null && validate) throw new Error('request/context is outside an open turn')
      return state
    case 'tool/ptc-dispatch-start':
    case 'tool/ptc-dispatch':
      if (state.turn === null && validate) throw new Error(`${type} is outside an open turn`)
      return state
    case 'llm/retry':
    case 'llm/retry-started':
      return applyRetryEvent(state, event, data, validate)
    case 'compaction/start':
    case 'compaction/summary':
    case 'compaction/end':
    case 'compaction/prune':
      return applyCompactionEvent(state, event, data, surface, validate)
    case 'user/message': {
      if (event.surfaceOp !== 'append') {
        const source = isRecord(data['source']) ? data['source'] : undefined
        if (source?.['kind'] === 'compact-checkpoint' && validate) {
          if (state.compaction !== undefined) {
            if (state.compaction.id !== source['compactionId']
              || state.compaction.command !== source['sourceCommandId']) {
              throw new Error('compaction checkpoint has no matching compaction/start')
            }
          } else if (state.turn !== null) {
            throw new Error('compaction checkpoint amendment is only allowed between turns')
          }
        }
      }
      return state
    }
    case 'session/end-seed':
      return state.compaction === undefined ? state : { ...state, compaction: undefined }
    default:
      return state
  }
}

/**
 * Reconstruct the lifecycle state from an already-committed event without
 * re-validating it. Used when a manager replays a log that a backend or an
 * earlier runtime already accepted; candidates are validated separately.
 * @param state - ownership state after every earlier event.
 * @param event - committed event to observe.
 * @returns the state implied by the event's boundary fields.
 */
export function observeRelationshipState(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
): SessionRelationshipState {
  return applyRelationshipEvent(state, event, [], false)
}

/**
 * Advance the lifecycle state for one event, refusing an event the loader
 * would reject.
 *
 * @param state - ownership state after every earlier event.
 * @param event - candidate event, typed structurally so the guard stays independent of the event union.
 * @param surface - current model-visible surface sequences, in order.
 * @returns the state after this event.
 * @throws when the event violates a loader lifecycle, tool, retry, compaction,
 *   or compaction-span relationship.
 */
export function advanceRelationshipState(
  state: SessionRelationshipState,
  event: SessionRelationshipEvent,
  surface: readonly number[],
  orphanCompactions?: ReadonlySet<number>,
): SessionRelationshipState {
  return applyRelationshipEvent(state, event, surface, true, orphanCompactions)
}
