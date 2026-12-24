/**
 * Child process for the SIGKILL crash-recovery test. It drives the real JSONL
 * persistence backend through a scripted session and reports confirmed flush
 * boundaries over IPC so the parent can kill it at a chosen point.
 */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

const rootArg = process.argv[2]
const rawIdArg = process.argv[3]
const scenarioArg = process.argv[4]
if (rootArg === undefined || rawIdArg === undefined || scenarioArg === undefined) {
  throw new Error('usage: crash-child.ts <root> <session-id> <scenario>')
}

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

function waitForever(): Promise<never> {
  return new Promise(() => {
    setInterval(() => undefined, 60_000)
  })
}

async function main(root: string, rawId: string, scenario: string): Promise<void> {
  const id = brandString<SessionId>(rawId)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  const session = ctx.sessions.create(id)
  await ctx.sessionPersistence.create(session.header)

  const confirm = async (): Promise<void> => {
    await ctx.sessions.flush(session)
    process.send?.({ type: 'confirmed', seq: session.seq })
  }
  const ready = (point: string): void => {
    process.send?.({ type: 'ready', point })
  }

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const prompt = session.append('user/message', user('hello'), { surfaceOp: 'append' })
  await confirm()

  if (scenario === 'mid-turn') {
    ready('mid-turn')
    await waitForever()
  }

  if (scenario === 'tool-call') {
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: assistantWithCall('call-1'),
    }, { surfaceOp: 'append' })
    session.append('tool/call', {
      turn: 1, step: 1, callId: 'call-1' as never, name: 'read', arguments: '{}',
    })
    await confirm()
    ready('tool-call')
    await waitForever()
  }

  if (scenario === 'append') {
    ready('append')
    const batch = Array.from({ length: 200 }, (_, index) => [
      'user/message',
      user(`${String(index)}:${'x'.repeat(20_000)}`),
      { surfaceOp: 'append' as const },
    ] as const)
    session.append(batch)
    await confirm()
    await waitForever()
  }

  if (scenario === 'mid-turn-compaction') {
    session.append('compaction/start', { compactionId: 'compact-mid' as never, turn: 1 })
    await confirm()
    ready('mid-turn-compaction')
    await waitForever()
  }

  if (scenario === 'between-turn-compaction') {
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await confirm()
    session.append('compaction/start', { compactionId: 'compact-between' as never, turn: null })
    await confirm()
    ready('between-turn-compaction')
    await waitForever()
  }

  if (scenario === 'after-turn-compaction') {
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
    await confirm()
    session.append('compaction/start', { compactionId: 'compact-1' as never, turn: null })
    await confirm()
    ready('after-turn-compaction')
    const summary = session.append('compaction/summary', {
      compactionId: 'compact-1' as never,
      summary: [{ type: 'text', text: 's'.repeat(200_000) }],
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
    await confirm()
    await waitForever()
  }

  throw new Error(`unknown scenario ${scenario}`)
}

process.on('disconnect', () => { process.exit(0) })
main(rootArg, rawIdArg, scenarioArg).catch((error: unknown) => {
  process.send?.({ type: 'error', message: error instanceof Error ? error.stack ?? error.message : String(error) })
  process.exit(1)
})
