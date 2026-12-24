import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, {
  KNOWN_SESSION_EVENT_TYPES,
  SessionLogOffset,
  interruptedTurnClosers,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import { assertReleasedV5Relationships } from '@deepseek-ai/dsh-session-format-v4-to-v5'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const roots: string[] = []
const contexts: Context[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-w145-agreement-'))
  roots.push(root)
  return root
}

async function mount(root: string): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return ctx
}

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function assistantWithCall(callId: string) {
  return createMessage({
    role: 'assistant',
    content: [{ type: 'tool-call', id: callId as never, name: 'read', arguments: '{}' }],
    source: { kind: 'model', provider: 'mock', model: 'mock' },
  })
}

function toolResult(callId: string) {
  return createToolResultMessage({
    callId: callId as never,
    content: [{ type: 'text', text: 'done' }],
    isError: false,
  })
}

describe('writer and loader relationship agreement', () => {
  it('reopens tool calls, interruption closers and after-turn compaction through the real loader', async () => {
    const root = await freshRoot()
    const id = brandString<SessionId>('agreement')
    const ctx = await mount(root)
    const session = ctx.sessions.create(id)
    const handle = await ctx.sessionPersistence.create(session.header)

    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const prompt = session.append('user/message', user('hello'), { surfaceOp: 'append' })
    session.append('request/header', {
      reason: 'initial',
      header: { config: { provider: 'mock', model: 'mock' } },
    })
    const assistant = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: assistantWithCall('call-1'),
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'call-1' as never, name: 'read', arguments: '{}',
    })
    const result = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: toolResult('call-1'),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // After-turn compaction between turns: the loader must accept the
    // checkpoint replacement and the summary span over the current surface.
    session.append('compaction/start', { compactionId: 'compact-1' as never, turn: null })
    const summary = session.append('compaction/summary', {
      compactionId: 'compact-1' as never,
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: prompt.seq, end: result.seq },
      shadowedSeqs: [prompt.seq, assistant.seq, result.seq],
      shadowedTokenCount: 3,
      provider: 'mock',
      model: 'mock',
    })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'checkpoint' }],
      source: { kind: 'compact-checkpoint', compactionId: 'compact-1' as never },
    }), {
      surfaceOp: { op: 'replace', startSeq: prompt.seq, endSeq: result.seq },
      sourceEventSeqs: [prompt.seq, assistant.seq, result.seq, summary.seq],
    })
    session.append('compaction/end', { compactionId: 'compact-1' as never, turn: null })

    // Interruption: an open turn with a started tool call and no result.
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    session.append('user/message', user('interrupted'), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 2,
      step: 1,
      stream: [],
      message: assistantWithCall('call-2'),
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn: 2, step: 1, callId: 'call-2' as never, name: 'read', arguments: '{}',
    })
    await ctx.sessions.flush(session)

    // The real crash-recovery path appends synthetic closers through the handle.
    const closers = interruptedTurnClosers(session.snapshotEvents())
    expect(closers.map(event => event.type)).toEqual(['tool/result', 'step/end', 'turn/end'])
    await handle.append(closers)
    await handle.close()
    await ctx.fiber.dispose()

    const reopened = await mount(root)
    const writer = await reopened.sessionPersistence.open(id, 'write')
    const loaded = await writer.read()
    expect(loaded.events.map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'request/header', 'assistant/message',
      'tool/call', 'tool/result', 'step/end', 'turn/end',
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
      'turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call',
      'tool/result', 'step/end', 'turn/end',
    ])
    assertReleasedV5Relationships({
      header: writer.header as never,
      events: loaded.events as never,
      inheritedEventCount: writer.inheritedEventCount,
    }, KNOWN_SESSION_EVENT_TYPES)

    // The reopened log accepts a new turn through the real writer and loader.
    const restored = reopened.sessions.create(id, {
      seed: loaded.events,
      meta: structuredClone(writer.header),
      inheritedEventCount: writer.inheritedEventCount,
    })
    // The constructor's resume marker is child work; persist it before the
    // next live append, as the agent loop's resume path does.
    const suffix = restored.snapshotEvents(SessionLogOffset(loaded.events.length))
    if (suffix.length > 0) await writer.append(suffix)
    restored.append('turn/start', { turn: 3 })
    restored.append('step/start', { turn: 3, step: 1 })
    restored.append('user/message', user('after reopen'), { surfaceOp: 'append' })
    restored.append('step/end', { turn: 3, step: 1 })
    restored.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    await reopened.sessions.flush(restored)
    await writer.close()
    await reopened.fiber.dispose()

    const final = await mount(root)
    const reader = await final.sessionPersistence.open(id, 'read')
    const finalEvents = (await reader.read()).events
    expect(finalEvents.slice(-5).map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'step/end', 'turn/end',
    ])
    assertReleasedV5Relationships({
      header: reader.header as never,
      events: finalEvents as never,
      inheritedEventCount: reader.inheritedEventCount,
    }, KNOWN_SESSION_EVENT_TYPES)
    await reader.close()
  })

  it('refuses an invalid live append before it can reach the stored log', async () => {
    const root = await freshRoot()
    const id = brandString<SessionId>('agreement-refusal')
    const ctx = await mount(root)
    const session = ctx.sessions.create(id)
    const handle = await ctx.sessionPersistence.create(session.header)
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', user('hello'), { surfaceOp: 'append' })
    const before = session.seq
    expect(() => session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: assistantWithCall('call-orphan'),
    }, { surfaceOp: 'append' })).not.toThrow()
    // The advertised call is unresolved, so closing the step must fail closed.
    expect(() => session.append('step/end', { turn: 1, step: 1 })).toThrow('leaves unresolved tool call')
    expect(session.seq).toBe(before + 1)
    await ctx.sessions.flush(session)
    await handle.close()
    await ctx.fiber.dispose()

    const reopened = await mount(root)
    const reader = await reopened.sessionPersistence.open(id, 'read')
    const events = (await reader.read()).events
    expect(events.map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'user/message', 'assistant/message',
    ])
    assertReleasedV5Relationships({
      header: reader.header as never,
      events: events as never,
      inheritedEventCount: reader.inheritedEventCount,
    }, KNOWN_SESSION_EVENT_TYPES)
    await reader.close()
  })
})
