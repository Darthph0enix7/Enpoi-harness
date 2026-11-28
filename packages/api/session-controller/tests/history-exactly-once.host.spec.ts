/** The Session Controller has one follow owner: each committed event and assistant frame is delivered once per stream. */

import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import type { SessionFollowFrame } from '../src/types.ts'
import type SessionController from '../src/index.ts'
import { createSessionTestController, installSessionReadTestServices } from './test-remote.ts'

const defaults = {
  defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  cwd: '/tmp',
}

async function harness(): Promise<{ ctx: Context; controller: SessionController; session: Session; agent: Agent }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await installSessionReadTestServices(ctx)
  const controller = await createSessionTestController(ctx, defaults)
  const session = ctx.sessions.create(undefined, { meta: { cwd: '/workspace' } })
  const agent = { id: session.id, session, status: 'running', ctx } as Agent
  await ctx.agents.register(agent)
  return { ctx, controller, session, agent }
}

async function next(iterator: AsyncIterator<SessionFollowFrame>, timeoutMs = 2000): Promise<SessionFollowFrame> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      iterator.next().then(result => {
        if (result.done === true) throw new Error('follow ended before the expected frame')
        return result.value
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for a follow frame')), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

describe('Session follow exactly-once delivery', () => {
  it('delivers every durable event and assistant frame once per follow generation', async () => {
    const { ctx, controller, session, agent } = await harness()
    const abort = new AbortController()
    try {
      const iterator = controller.follow({
        address: { kind: 'session', sessionId: session.id },
        assistantStream: true,
      }, abort.signal)[Symbol.asyncIterator]()
      await expect(next(iterator)).resolves.toMatchObject({ type: 'snapshot', assistantStream: { revision: 0 } })

      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'one' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: {
          type: 'start',
          attemptId: brandString<LlmAttemptId>('exactly-once'),
          revision: 1,
          turn: 1,
          step: 1,
        },
      })

      const frames: SessionFollowFrame[] = []
      for (let index = 0; index < 4; index += 1) frames.push(await next(iterator))
      const events = frames.filter((frame): frame is Extract<SessionFollowFrame, { type: 'event' }> => frame.type === 'event')
      expect(events.map(frame => frame.event.seq)).toEqual([0, 1, 2])
      expect(new Set(events.map(frame => frame.event.seq)).size).toBe(3)
      expect(frames.filter(frame => frame.type === 'assistant-stream')).toHaveLength(1)

      // One more append yields exactly one more frame; nothing is replayed.
      session.append('turn/start', { turn: 2 })
      const extra = await next(iterator)
      expect(extra).toMatchObject({ type: 'event', event: { seq: 3 } })
      // No second frame for seq 3 is queued behind it.
      await expect(Promise.race([
        iterator.next().then(result => result.done === true ? 'done' : 'extra'),
        new Promise(resolve => setTimeout(() => resolve('quiet'), 50)),
      ])).resolves.toBe('quiet')
    } finally {
      abort.abort()
      await ctx.fiber.dispose()
    }
  })

  it('keeps two concurrent follows independent, each receiving one copy of the event', async () => {
    const { ctx, controller, session, agent } = await harness()
    const firstAbort = new AbortController()
    const secondAbort = new AbortController()
    try {
      const open = (signal: AbortSignal) => controller.follow({
        address: { kind: 'session', sessionId: session.id },
        assistantStream: true,
      }, signal)[Symbol.asyncIterator]()
      const first = open(firstAbort.signal)
      const second = open(secondAbort.signal)
      await Promise.all([next(first), next(second)])

      session.append('turn/start', { turn: 1 })
      ctx.emit('agent/assistant-stream', {
        agent,
        frame: {
          type: 'start',
          attemptId: brandString<LlmAttemptId>('two-follows'),
          revision: 1,
          turn: 1,
          step: 1,
        },
      })
      const [firstFrame, secondFrame] = await Promise.all([next(first), next(second)])
      expect(firstFrame).toMatchObject({ type: 'event', event: { seq: 0 } })
      expect(secondFrame).toMatchObject({ type: 'event', event: { seq: 0 } })
      const [firstAssistant, secondAssistant] = await Promise.all([next(first), next(second)])
      expect(firstAssistant).toMatchObject({ type: 'assistant-stream' })
      expect(secondAssistant).toMatchObject({ type: 'assistant-stream' })
    } finally {
      firstAbort.abort()
      secondAbort.abort()
      await ctx.fiber.dispose()
    }
  })
})
