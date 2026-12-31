/** The Host sideChat endpoint the terminal client calls, with a scripted model. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/lifecycle-chrome/session.v3.jsonl', import.meta.url))

function textChunks(text: string) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

describe('terminal side chat over the Host sideChat service', () => {
  let scaffold: WebScaffold
  let root: string | undefined
  let sessionId: string

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-side-chat-term-'))
    const replayOverride = join(root, 'replay.override.json')
    await writeFile(replayOverride, JSON.stringify([
      { kind: 'chunks', chunks: textChunks('TERMINAL-SIDE-ANSWER') },
      { kind: 'chunks', chunks: textChunks('TERMINAL-FOLLOWUP-ANSWER') },
    ]))
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride, compareReplaySession: false })
    await scaffold.ctx.settings.update('ui-settings-general', { onboardingCompleted: '2026-10-03.1' })
    scaffold.ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'deepseek-official', model: 'deepseek-v4-flash' }] }
        : undefined,
    } as never)
    const session = scaffold.ctx.sessions.create('term-session' as never, { meta: { cwd: scaffold.workspaceCwd } })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello from the terminal test' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await scaffold.ctx.sessions.flush(session)
    sessionId = String(session.id)
  })

  afterAll(async () => {
    try { await scaffold?.close() } finally {
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    }
  })

  it('asks and follows up through the sideChat RPC the terminal client uses', async () => {
    const rpc = async (method: string, args: unknown): Promise<unknown> => {
      const response = await scaffold.hostFetch(`/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `${method}-${String(Date.now())}`, method, payload: { args } }),
      })
      expect(response.ok).toBe(true)
      const body = await response.json() as { result?: { ok?: boolean; value?: unknown; error?: unknown } }
      if (body.result?.ok !== true) throw new Error(JSON.stringify(body.result?.error))
      return body.result.value
    }
    const first = await rpc('sideChat/ask', { request: { sessionId, question: 'hello terminal', newThreadId: 'term-thread-1' } }) as {
      answer: string
      threadId: string
      provider: string
      model: string
    }
    const second = await rpc('sideChat/ask', { request: { sessionId, question: 'follow up', threadId: 'term-thread-1' } }) as {
      answer: string
      threadId: string
    }
    const threads = await rpc('sideChat/threads', { request: { sessionId } }) as Array<{
      threadId: string
      turns: Array<{ question: string; answer?: string }>
    }>
    expect(first.answer).toBe('TERMINAL-SIDE-ANSWER')
    expect(first.threadId).toBe('term-thread-1')
    expect(first.provider).toBe('deepseek-official')
    expect(first.model).toBe('deepseek-v4-flash')
    expect(second.answer).toBe('TERMINAL-FOLLOWUP-ANSWER')
    expect(second.threadId).toBe('term-thread-1')
    expect(threads[0]?.turns.map(turn => turn.question)).toEqual(['hello terminal', 'follow up'])
  }, 60_000)
})
