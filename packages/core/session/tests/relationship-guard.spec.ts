import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, {
  type SessionId,
  type SessionSeq,
  advanceRelationshipState,
  INITIAL_SESSION_RELATIONSHIP_STATE,
} from '@deepseek-ai/dsh-session'

async function store(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  return ctx
}

function id(value: string): SessionId {
  return brandString<SessionId>(value)
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

describe('write-time relationship guard', () => {
  it('tracks turn and step ownership across boundaries', () => {
    let state = INITIAL_SESSION_RELATIONSHIP_STATE
    state = advanceRelationshipState(state, { type: 'turn/start', seq: 0, data: { turn: 1 } }, [])
    expect(state).toMatchObject({ turn: 1, step: null })
    state = advanceRelationshipState(state, { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } }, [])
    expect(state).toMatchObject({ turn: 1, step: 1 })
    state = advanceRelationshipState(state, { type: 'step/end', seq: 2, data: { turn: 1, step: 1 } }, [])
    expect(state).toMatchObject({ turn: 1, step: null })
  })

  it('refuses a step-owned event outside its open step', () => {
    expect(() => advanceRelationshipState(
      INITIAL_SESSION_RELATIONSHIP_STATE,
      { type: 'developer/message', seq: 4, data: { turn: 1, step: 1 } },
      [],
    )).toThrow('does not match an open turn and step')
  })

  it('refuses a compaction span that is not the exact positional surface slice', () => {
    const opened = advanceRelationshipState(
      INITIAL_SESSION_RELATIONSHIP_STATE,
      { type: 'compaction/start', seq: 5, data: { compactionId: 'c', turn: null } },
      [2, 3],
    )
    const summary = {
      type: 'compaction/summary',
      seq: 6,
      data: {
        compactionId: 'c',
        shadowedRange: { start: 2, end: 3 },
        shadowedSeqs: [3, 2],
      },
    }
    expect(() => advanceRelationshipState(
      opened,
      summary,
      [2, 3],
    )).toThrow('shadowedRange must match the first and last shadowedSeqs')
    expect(() => advanceRelationshipState(
      opened,
      { ...summary, data: { ...summary.data, shadowedSeqs: [2, 3] } },
      [2, 3],
    )).not.toThrow()
  })

  it('refuses a step-orphan developer/message at the append site', async () => {
    const ctx = await store()
    const session = ctx.sessions.create(id('guard-step-orphan'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', user('kept'), { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const before = session.seq
    expect(() => session.append('developer/message', {
      turn: 1,
      step: 1,
      message: createDeveloperMessage({ source: { kind: 'test' }, content: [{ type: 'text', text: 'orphan' }] }),
    }, { surfaceOp: 'append' })).toThrow('does not match an open turn and step')
    expect(session.seq).toBe(before)
  })

  it('refuses a numerically sorted compaction span at the append site', async () => {
    const ctx = await store()
    const session = ctx.sessions.create(id('guard-span'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', user('one'), { surfaceOp: 'append' })
    session.append('user/message', user('two'), { surfaceOp: 'append' })
    const compactionId = 'guard-compaction' as never
    session.append('compaction/start', { compactionId, turn: 1 })
    const before = session.seq
    expect(() => session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: 2 as SessionSeq, end: 3 as SessionSeq },
      shadowedSeqs: [3 as SessionSeq, 2 as SessionSeq],
      shadowedTokenCount: 2,
      provider: 'test',
      model: 'test',
    })).toThrow('shadowedRange must match the first and last shadowedSeqs')
    expect(session.seq).toBe(before)
  })
})
