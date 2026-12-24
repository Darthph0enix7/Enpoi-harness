import { describe, expect, it } from 'vitest'
import {
  advanceRelationshipState,
  INITIAL_SESSION_RELATIONSHIP_STATE,
  orphanCompactionSeqs,
  type SessionRelationshipState,
} from '../src/relationship-guard.ts'
import { observeRelationshipState } from '../src/relationship-guard.ts'

type GuardEvent = {
  readonly type: string
  readonly seq: number
  readonly data?: unknown
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: unknown
}

const step = { turn: 1, step: 1 }
const call = { type: 'tool-call', id: 'call', name: 'read', arguments: '{}' }
const assistant = (content: unknown[] = [call], extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'assistant/message',
  seq: 0,
  data: {
    ...step,
    stream: [],
    message: {
      id: 'assistant',
      role: 'assistant',
      source: { kind: 'model', provider: 'mock', model: 'mock' },
      content,
    },
    ...extra,
  },
  surfaceOp: 'append',
})
const toolCall = (extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'tool/call',
  seq: 0,
  data: { ...step, callId: 'call', name: 'read', arguments: '{}', ...extra },
})
const toolResult = (extra: Record<string, unknown> = {}, surfaceOp: unknown = 'append'): GuardEvent => ({
  type: 'tool/result',
  seq: 0,
  data: {
    ...step,
    message: {
      id: 'result',
      role: 'tool',
      source: { kind: 'tool', callId: 'call' },
      toolCallId: 'call',
      content: [{ type: 'text', text: 'done' }],
    },
    ...extra,
  },
  surfaceOp,
})
const request = (provider = 'mock'): GuardEvent => ({
  type: 'request/header',
  seq: 0,
  data: { reason: 'initial', header: { config: { provider, model: 'mock' } } },
})
const retry = (extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'llm/retry',
  seq: 0,
  data: { ...step, retryId: 'retry', retry: 1, provider: 'mock', policyKey: 'policy', ...extra },
})
const retryStarted = (extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'llm/retry-started',
  seq: 0,
  data: { ...step, retryId: 'retry', retry: 1, ...extra },
})
const compactionStart = (extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'compaction/start',
  seq: 9,
  data: { compactionId: 'c', turn: 1, ...extra },
})
const compactionSummary = (extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'compaction/summary',
  seq: 10,
  data: {
    compactionId: 'c',
    summary: [{ type: 'text', text: 'summary' }],
    shadowedRange: { start: 2, end: 2 },
    shadowedSeqs: [2],
    shadowedTokenCount: 1,
    provider: 'mock',
    model: 'mock',
    ...extra,
  },
})
const compactionEnd = (extra: Record<string, unknown> = {}): GuardEvent => ({
  type: 'compaction/end',
  seq: 11,
  data: { compactionId: 'c', turn: 1, ...extra },
})

function run(events: readonly GuardEvent[], surface: readonly number[] = []): SessionRelationshipState {
  let state = INITIAL_SESSION_RELATIONSHIP_STATE
  for (const event of events) state = advanceRelationshipState(state, event, surface)
  return state
}

function openStep(): SessionRelationshipState {
  return run([
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: step },
  ])
}

describe('write-time relationship guard gaps', () => {
  it('refuses assistant/message, tool/call and appended tool/result outside an open step', () => {
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, assistant(), [])).toThrow('does not match an open turn and step')
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, toolCall(), [])).toThrow('does not match an open turn and step')
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, toolResult(), [])).toThrow('does not match an open turn and step')
  })

  it('allows a tool/result replacement between turns (compaction stub)', () => {
    const state = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      { type: 'step/end', seq: 3, data: step },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ])
    expect(() => advanceRelationshipState(state, toolResult({}, { op: 'replace', startSeq: 2, endSeq: 2 }), [2])).not.toThrow()
  })

  it('guards the advertised tool lifecycle', () => {
    const state = openStep()
    expect(() => advanceRelationshipState(state, toolResult(), [])).toThrow('has no advertised tool lifecycle')
    expect(() => advanceRelationshipState(state, toolCall(), [])).toThrow('has no advertised tool lifecycle')
    const advertised = advanceRelationshipState(state, assistant(), [])
    expect(() => advanceRelationshipState(advertised, toolCall({ name: 'other' }), [])).toThrow('does not match one advertised tool call')
    expect(() => advanceRelationshipState(advertised, toolCall({ arguments: '[]' }), [])).toThrow('does not match one advertised tool call')
    expect(() => advanceRelationshipState(advertised, assistant(), [])).toThrow('repeats advertised tool call')
    expect(() => advanceRelationshipState(advertised, { type: 'step/end', seq: 0, data: step }, [])).toThrow('leaves unresolved tool call')
    expect(() => advanceRelationshipState(advertised, { type: 'turn/end', seq: 0, data: { turn: 1, reason: { kind: 'completed' } } }, [])).toThrow('does not match the open turn with no open step')
    const started = advanceRelationshipState(advertised, toolCall(), [])
    expect(() => advanceRelationshipState(started, toolCall(), [])).toThrow('does not match one advertised tool call')
    const resolved = advanceRelationshipState(started, toolResult(), [])
    expect(() => advanceRelationshipState(resolved, { type: 'step/end', seq: 0, data: step }, [])).not.toThrow()
  })

  it('accepts the exact not-started repair and rejects invented repairs', () => {
    const advertised = advanceRelationshipState(openStep(), assistant(), [])
    const repair = toolResult({
      error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
      message: {
        id: 'interrupted-tool-result-call-7',
        role: 'tool',
        source: { kind: 'tool', callId: 'call' },
        toolCallId: 'call',
        isError: true,
        content: [{ type: 'text', text: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.' }],
      },
    })
    expect(() => advanceRelationshipState(advertised, repair, [])).not.toThrow()
    const invented = toolResult({
      error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
      message: {
        id: 'made-up',
        role: 'tool',
        source: { kind: 'tool', callId: 'call' },
        toolCallId: 'call',
        isError: true,
        content: [{ type: 'text', text: 'invented' }],
      },
    })
    expect(() => advanceRelationshipState(advertised, invented, [])).toThrow('is not the exact TOOL_NOT_STARTED repair')
  })

  it('guards turn and step numbering and boundaries', () => {
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, { type: 'turn/start', seq: 0, data: { turn: 2 } }, [])).toThrow('does not open the expected turn')
    const open = run([{ type: 'turn/start', seq: 0, data: { turn: 1 } }])
    expect(() => advanceRelationshipState(open, { type: 'turn/start', seq: 1, data: { turn: 1 } }, [])).toThrow('does not open the expected turn')
    expect(() => advanceRelationshipState(open, { type: 'step/start', seq: 1, data: { turn: 1, step: 2 } }, [])).toThrow('does not match the open turn and next step')
    expect(() => advanceRelationshipState(open, { type: 'step/end', seq: 1, data: step }, [])).toThrow('does not match an open turn and step')
    const withStep = advanceRelationshipState(open, { type: 'step/start', seq: 1, data: step }, [])
    expect(() => advanceRelationshipState(withStep, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } }, [])).toThrow('does not match the open turn with no open step')
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, { type: 'turn/end', seq: 0, data: { turn: 1, reason: { kind: 'completed' } } }, [])).toThrow('does not match the open turn with no open step')
  })

  it('requires an open turn for request/header, request/context and PTC dispatch', () => {
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, request(), [])).toThrow('outside an open turn')
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, { type: 'request/context', seq: 0, data: { provider: 'mock', model: 'mock' } }, [])).toThrow('outside an open turn')
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, { type: 'tool/ptc-dispatch-start', seq: 0, data: { rootCallId: 'r', parentCallId: 'r', subCallId: 's', name: 'read', arguments: {} } }, [])).toThrow('outside an open turn')
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, { type: 'tool/ptc-dispatch', seq: 0, data: { rootCallId: 'r', parentCallId: 'r', subCallId: 's', name: 'read', arguments: {} } }, [])).toThrow('outside an open turn')
  })

  it('guards llm/retry ownership, provider and attempt sequence', () => {
    const open = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      request('mock'),
    ])
    expect(() => advanceRelationshipState(INITIAL_SESSION_RELATIONSHIP_STATE, retry(), [])).toThrow('does not match the current turn and step')
    expect(() => advanceRelationshipState(open, retry({ provider: 'other' }), [])).toThrow('provider does not match')
    expect(() => advanceRelationshipState(open, retry({ retry: 2 }), [])).toThrow('skips its policy attempt sequence')
    const first = advanceRelationshipState(open, retry(), [])
    expect(() => advanceRelationshipState(first, retry({ retryId: 'other', retry: 2 }), [])).toThrow('must keep one retryId per policy chain')
    expect(() => advanceRelationshipState(first, retryStarted(), [])).not.toThrow()
    const started = advanceRelationshipState(first, retryStarted(), [])
    expect(() => advanceRelationshipState(started, retryStarted(), [])).toThrow('repeats one scheduled attempt')
    expect(() => advanceRelationshipState(open, retryStarted(), [])).toThrow('pairs no prior scheduled attempt')
    expect(() => advanceRelationshipState(first, retryStarted({ turn: 2 }), [])).toThrow('changes scheduled coordinates')
  })

  it('guards compaction ownership, overlap, summary and end rules', () => {
    const open = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
    ])
    expect(() => advanceRelationshipState(open, compactionStart({ turn: 2 }), [2])).toThrow('does not match the open turn')
    expect(() => advanceRelationshipState(open, compactionStart({ turn: null }), [2])).toThrow('does not match the open turn')
    const started = advanceRelationshipState(open, compactionStart(), [2])
    expect(() => advanceRelationshipState(started, compactionStart(), [2])).toThrow('overlaps an open compaction')
    expect(() => advanceRelationshipState(started, compactionSummary({ compactionId: 'other' }), [2])).toThrow('has no matching compaction/start')
    expect(() => advanceRelationshipState(started, compactionEnd(), [2])).toThrow('successful compaction/end requires one summary')
    const summarized = advanceRelationshipState(started, compactionSummary(), [2])
    expect(() => advanceRelationshipState(summarized, compactionSummary(), [2])).toThrow('compaction/summary repeats')
    expect(() => advanceRelationshipState(summarized, compactionEnd({ turn: 2 }), [2])).toThrow('changes its owner turn')
    expect(() => advanceRelationshipState(summarized, compactionEnd(), [2])).not.toThrow()
    expect(() => advanceRelationshipState(started, compactionEnd({ error: 'failed' }), [2])).not.toThrow()
    expect(() => advanceRelationshipState(open, compactionSummary(), [2])).toThrow('has no matching compaction/start')
    expect(() => advanceRelationshipState(open, compactionEnd(), [2])).toThrow('has no matching compaction/start')
  })

  it('refuses turn boundaries crossing an open compaction and allows compaction between turns', () => {
    const open = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      compactionStart(),
    ], [2])
    expect(() => advanceRelationshipState(open, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } }, [2])).toThrow('crosses an open compaction')
    const between = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      { type: 'step/end', seq: 3, data: step },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      compactionStart({ turn: null }),
    ], [2])
    expect(() => advanceRelationshipState(between, { type: 'turn/start', seq: 6, data: { turn: 2 } }, [2])).toThrow('crosses an open compaction')
    const closed = advanceRelationshipState(between, compactionEnd({ turn: null, error: 'failed' }), [2])
    expect(() => advanceRelationshipState(closed, { type: 'turn/start', seq: 7, data: { turn: 2 } }, [2])).not.toThrow()
  })

  it('allows a turn boundary crossing a compaction orphaned by a later end-seed', () => {
    const events: GuardEvent[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'user/message', seq: 1, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      compactionStart({ turn: 1 }),
      { type: 'turn/end', seq: 10, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'session/end-seed', seq: 11, data: { inherited: true } },
    ]
    const orphaned = orphanCompactionSeqs(events)
    expect([...orphaned]).toEqual([9])
    let state = INITIAL_SESSION_RELATIONSHIP_STATE
    for (const event of events) state = advanceRelationshipState(state, event, [1], orphaned)
    expect(state.compaction).toBeUndefined()
    expect(() => run(events, [1])).toThrow('crosses an open compaction')
  })

  it('clears an open compaction at session/end-seed', () => {
    const open = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      compactionStart(),
      { type: 'session/end-seed', seq: 4, data: { inherited: true } },
    ], [2])
    const endedStep = advanceRelationshipState(open, { type: 'step/end', seq: 5, data: step }, [2])
    expect(() => advanceRelationshipState(endedStep, { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } }, [2])).not.toThrow()
  })

  it('guards a compaction checkpoint against an open compaction identity', () => {
    const open = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      compactionStart(),
    ], [2])
    const checkpoint = (compactionId: string): GuardEvent => ({
      type: 'user/message',
      seq: 4,
      data: {
        id: 'checkpoint',
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId, sourceCommandId: undefined },
        content: [],
      },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
    })
    expect(() => advanceRelationshipState(open, checkpoint('other'), [2])).toThrow('has no matching compaction/start')
    expect(() => advanceRelationshipState(open, checkpoint('c'), [2])).not.toThrow()
    const openTurn = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
    ], [2])
    expect(() => advanceRelationshipState(openTurn, checkpoint('c'), [2])).toThrow('only allowed between turns')
  })

  it('reconstructs state through observe for restored and forked logs', () => {
    const events: GuardEvent[] = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      { ...assistant(), seq: 3 },
      { ...toolCall(), seq: 4 },
      { ...toolResult(), seq: 5 },
      { type: 'step/end', seq: 6, data: step },
      { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'session/end-seed', seq: 8, data: { inherited: true } },
    ]
    let state = INITIAL_SESSION_RELATIONSHIP_STATE
    for (const event of events) state = observeRelationshipState(state, event)
    expect(state.turn).toBeNull()
    expect(state.nextTurn).toBe(2)
    expect(state.tools.size).toBe(0)
    expect(() => advanceRelationshipState(state, { type: 'turn/start', seq: 9, data: { turn: 2 } }, [])).not.toThrow()
  })

  it('accepts synthesized interruption closers after an open tool call', () => {
    const open = run([
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: step },
      { type: 'user/message', seq: 2, data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [] }, surfaceOp: 'append' },
      { ...assistant(), seq: 3 },
      { ...toolCall(), seq: 4 },
    ], [2])
    const closer = toolResult({
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      message: {
        id: 'interrupted-tool-result-call-5',
        role: 'tool',
        source: { kind: 'tool', callId: 'call' },
        toolCallId: 'call',
        isError: true,
        content: [{ type: 'text', text: 'The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.' }],
      },
    })
    const closed = advanceRelationshipState(open, { ...closer, seq: 5, sourceEventSeqs: [4] }, [2])
    const ended = advanceRelationshipState(closed, { type: 'step/end', seq: 6, data: step }, [2])
    expect(() => advanceRelationshipState(ended, { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'interrupted' } } }, [2])).not.toThrow()
  })
})
