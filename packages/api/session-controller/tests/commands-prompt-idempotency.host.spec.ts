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
