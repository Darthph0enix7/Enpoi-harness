/** Host-stamped source authority is additive, durable, and preserved by strict V5 reopen. */
import { Context } from '@deepseek-ai/cordis'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionStore from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('source authority durability', () => {
  it('preserves an additive host authority marker through strict cold reopen', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-authority-source-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.create(brandString<SessionId>('authority-source'), { meta: { cwd: '/work', createdAt: 1 } })
    const writeHandle = await ctx.sessionPersistence.create(session.header)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'owner instruction' }],
      source: { kind: 'user', rpcId: 'owner-1' as never, authority: 'owner' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', { header: { config: { provider: 'fixture', model: 'fixture' } }, reason: 'initial' })
    session.append('assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: createMessage({ role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'ok' }] }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessions.flush(session)
    await writeHandle.close()

    const reader = await ctx.sessionPersistence.open(session.id, 'read')
    try {
      const read = await reader.read()
      const user = read.events.find(event => event.type === 'user/message')
      expect(user?.type).toBe('user/message')
      if (user?.type !== 'user/message') throw new Error('missing user event')
      expect(user.data.source).toMatchObject({ kind: 'user', rpcId: 'owner-1', authority: 'owner' })
    } finally {
      await reader.close()
    }
  })
})
