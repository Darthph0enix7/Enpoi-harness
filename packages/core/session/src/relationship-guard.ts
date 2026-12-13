/**
 * Write-time lifecycle relationships shared by every session writer.
 *
 * The loader validates a stored artifact with
 * `packages/session/session-format-v3-to-v4/src/relationships.ts`: a step-owned
 * event must name the open turn and step, and a compaction span must name the
 * exact positional slice of the current surface. Writers that skip either rule
 * produce a log the loader refuses, so the append surface runs the same checks
 * before an event enters the log and fails closed.
 *
 * This module is deliberately dependency-free and browser-safe: the session
 * package cannot import a storage-format package.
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

/** Ownership coordinates the guard carries between events. */
export interface SessionRelationshipState {
  /** Open turn number, or null between turns. */
  readonly turn: number | null
  /** Open step number, or null between steps. */
  readonly step: number | null
}

/** State before any event has been observed. */
export const INITIAL_SESSION_RELATIONSHIP_STATE: SessionRelationshipState = Object.freeze({
  turn: null,
  step: null,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw new Error(`${subject} must be a non-negative safe integer`)
  }
  return value
}

/** Validate a durable event sequence with the wording the compaction validator uses. */
function countEventSeq(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw new Error(`${subject} must be a non-negative safe integer event seq`)
  }
  return value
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
  event: { readonly type: string; readonly seq: number; readonly data?: unknown },
): SessionRelationshipState {
  const data = isRecord(event.data) ? event.data : undefined
  switch (event.type) {
    case 'turn/start':
      return { turn: typeof data?.['turn'] === 'number' ? data['turn'] : state.turn, step: null }
    case 'turn/end':
      return { turn: null, step: null }
    case 'step/start':
      return { turn: state.turn, step: typeof data?.['step'] === 'number' ? data['step'] : state.step }
    case 'step/end':
      return { turn: state.turn, step: null }
    default:
      return state
  }
}

/**
 * Advance the lifecycle state for one event, refusing an event the loader
 * would reject.
 *
 * @param state - ownership state after every earlier event.
 * @param event - candidate event, typed structurally so the guard stays independent of the event union.
 * @param surface - current model-visible surface sequences, in order.
 * @returns the state after this event.
 * @throws when a step-owned event is outside its open step, or a compaction
 *   span does not name the exact current positional surface slice.
 */
export function advanceRelationshipState(
  state: SessionRelationshipState,
  event: { readonly type: string; readonly seq: number; readonly data?: unknown },
  surface: readonly number[],
): SessionRelationshipState {
  const type = event.type
  const data = isRecord(event.data) ? event.data : undefined

  if (STEP_OWNED_TYPES.has(type)) {
    if (state.turn === null || state.step === null
      || data?.['turn'] !== state.turn || data['step'] !== state.step) {
      throw new Error(`session event "${type}" at seq ${String(event.seq)} does not match an open turn and step`)
    }
  }

  if (COMPACTION_SPAN_TYPES.has(type)) {
    const range = isRecord(data?.['shadowedRange']) ? data['shadowedRange'] : undefined
    const startSeq = countEventSeq(range?.['start'], `${type} shadowedRange.start`)
    const endSeq = countEventSeq(range?.['end'], `${type} shadowedRange.end`)
    const declared = data?.['shadowedSeqs']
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

  switch (type) {
    case 'turn/start':
      return { turn: count(data?.['turn'], 'turn/start turn'), step: null }
    case 'turn/end':
      return { turn: null, step: null }
    case 'step/start':
      return { turn: state.turn, step: count(data?.['step'], 'step/start step') }
    case 'step/end':
      return { turn: state.turn, step: null }
    default:
      return state
  }
}
