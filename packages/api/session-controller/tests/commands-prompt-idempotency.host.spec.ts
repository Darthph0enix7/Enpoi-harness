/** One prompt-idempotency decision path: a request id is admitted at most once, including after revert. */

import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import type SessionController from '../src/index.ts'
import { createSessionTestController, testSessionPersistence } from './test-remote.ts'

const defaults = {
  defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  cwd: '/tmp',
}

async function harness(): Promise<{
  ctx: Context
  controller: SessionController
  sessionId: SessionId
  followup: ReturnType<typeof vi.fn>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  const sessionId = SessionId('prompt-idempotency')
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1, isSeeded: false, cwd: '/workspace',
  }
  ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
    list: () => Promise.resolve([header]),
    inspect: () => Promise.resolve({ meta: header, events: [] }),
  }) as never)
  const controller = await createSessionTestController(ctx, defaults)
  const session = ctx.sessions.create(sessionId, { meta: header })
  const followup = vi.fn()
  const agent = {
    id: sessionId,
    session,
    status: 'idle',
    ctx,
    inbox: { nextTurn: [], nextStep: [] },
    followup,
    steer: vi.fn(),
  } as unknown as Agent
  await ctx.agents.register(agent)
  return { ctx, controller, sessionId, followup }
}

describe('prompt request-id idempotency', () => {
  it('admits an existing durable request id once, and retrying it after a revert still reports accepted without a second send', async () => {
    const { ctx, controller, sessionId, followup } = await harness()
    try {
      const session = ctx.sessions.get(sessionId)!
      const original = createUserMessage({
        content: [{ type: 'text', text: 'first query' }],
        source: { kind: 'user', rpcId: 'dup-request' as never },
      })
      session.append('user/message', original, { surfaceOp: 'append' })
      const anchor = session.snapshotEvents().find(event => event.type === 'user/message')!.seq

      const signal = new AbortController().signal
      await expect(controller.prompt({
        requestId: 'dup-request' as never,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'first query' }],
      }, signal)).resolves.toEqual({ accepted: true })
      expect(followup).not.toHaveBeenCalled()

      await expect(controller.revert({ sessionId, atSeq: anchor })).resolves.toMatchObject({ accepted: true })
      expect(session.snapshotEvents().some(event => event.type === 'revert/state')).toBe(true)

      // Exactly the fork contract: the append-only log already carries this
      // request id, so the retried RPC is an idempotent replay, not a new send.
      await expect(controller.prompt({
        requestId: 'dup-request' as never,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'first query' }],
      }, signal)).resolves.toEqual({ accepted: true })
      expect(followup).not.toHaveBeenCalled()

      await expect(controller.prompt({
        requestId: 'fresh-request' as never,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 'edited query' }],
      }, signal)).resolves.toEqual({ accepted: true })
      expect(followup).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})


describe('strict peer steer turn revalidation', () => {
  it('refuses when the intended turn changed at enqueue and still permits Web steer', async () => {
    const { ctx, controller, sessionId } = await harness()
    try {
      const session = ctx.sessions.get(sessionId)!
      session.append('turn/start', { turn: 1 } as never)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as never)
      session.append('turn/start', { turn: 2 } as never)
      const agent = ctx.agents.get(sessionId)! as unknown as { status: string; steer: ReturnType<typeof vi.fn> }
      agent.status = 'running'
      const signal = new AbortController().signal

      await expect(controller.prompt({
        requestId: 'steer-stale' as never,
        sessionId,
        mode: 'steer',
        expectedTurn: 1,
        content: [{ type: 'text', text: 'stale steer' }],
      }, signal)).rejects.toMatchObject({ code: 'session/agent-busy', details: { reason: 'STEER_TURN_CHANGED' } })
      expect(agent.steer).not.toHaveBeenCalled()

      await expect(controller.prompt({
        requestId: 'steer-current' as never,
        sessionId,
        mode: 'steer',
        expectedTurn: 2,
        content: [{ type: 'text', text: 'current steer' }],
      }, signal)).resolves.toEqual({ accepted: true })
      expect(agent.steer).toHaveBeenCalledTimes(1)

      // Web callers omit expectedTurn; their existing steer behavior is unchanged.
      await expect(controller.prompt({
        requestId: 'web-steer' as never,
        sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: 'web steer' }],
      }, signal)).resolves.toEqual({ accepted: true })
      expect(agent.steer).toHaveBeenCalledTimes(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})


describe('host admission callback', () => {
  it('runs after awaits and before queue or steer enqueue, committing nothing when denied', async () => {
    const { ctx, controller, sessionId, followup } = await harness()
    try {
      const session = ctx.sessions.get(sessionId)!
      session.append('turn/start', { turn: 1 } as never)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } } as never)
      session.append('turn/start', { turn: 2 } as never)
      const agent = ctx.agents.get(sessionId)! as unknown as { status: string; steer: ReturnType<typeof vi.fn> }
      agent.status = 'running'
      const signal = new AbortController().signal
      const deniedSteer = {
        requestId: 'admit-steer-denied' as never, sessionId, mode: 'steer' as const, expectedTurn: 2,
        content: [{ type: 'text' as const, text: 'denied steer' }],
      }
      Object.defineProperty(deniedSteer, Symbol.for('dsh.prompt.host-admission'), {
        value: () => { throw new Error('admission denied') }, enumerable: false,
      })
      await expect(controller.prompt(deniedSteer, signal)).rejects.toThrow()
      expect(agent.steer).not.toHaveBeenCalled()

      const deniedQueue = {
        requestId: 'admit-queue-denied' as never, sessionId, mode: 'queue' as const,
        content: [{ type: 'text' as const, text: 'denied queue' }],
      }
      Object.defineProperty(deniedQueue, Symbol.for('dsh.prompt.host-admission'), {
        value: () => { throw new Error('admission denied') }, enumerable: false,
      })
      await expect(controller.prompt(deniedQueue, signal)).rejects.toThrow()
      expect(followup).not.toHaveBeenCalled()
      expect(session.snapshotEvents().some(event => event.type === 'user/message')).toBe(false)

      const allowedQueue = {
        requestId: 'admit-queue-ok' as never, sessionId, mode: 'queue' as const,
        content: [{ type: 'text' as const, text: 'allowed queue' }],
      }
      Object.defineProperty(allowedQueue, Symbol.for('dsh.prompt.host-admission'), {
        value: () => {}, enumerable: false,
      })
      await expect(controller.prompt(allowedQueue, signal)).resolves.toEqual({ accepted: true })
      expect(followup).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})


describe('host admission after attachment await', () => {
  it('revalidates after the attachment admission await and leaves no queue entry when denied', async () => {
    const { ctx, controller, sessionId, followup } = await harness()
    try {
      const session = ctx.sessions.get(sessionId)!
      const gate = Promise.withResolvers<undefined>()
      const entered = Promise.withResolvers<undefined>()
      const original = ctx.attachments.admitPromptContent.bind(ctx.attachments)
      ctx.attachments.admitPromptContent = async (content: Parameters<typeof original>[0]) => {
        entered.resolve(undefined)
        await gate.promise
        return original(content)
      }
      let stale = false
      const request = {
        requestId: 'admit-attachment' as never, sessionId, mode: 'queue' as const,
        content: [{ type: 'text' as const, text: 'attachment gated' }],
      }
      Object.defineProperty(request, Symbol.for('dsh.prompt.host-admission'), {
        value: () => { if (stale) throw new Error('stale generation') }, enumerable: false,
      })
      const pending = controller.prompt(request, new AbortController().signal)
      await entered.promise
      stale = true
      gate.resolve(undefined)
      await expect(pending).rejects.toThrow()
      expect(followup).not.toHaveBeenCalled()
      expect(session.snapshotEvents().some(event => event.type === 'user/message')).toBe(false)
      ctx.attachments.admitPromptContent = original
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
