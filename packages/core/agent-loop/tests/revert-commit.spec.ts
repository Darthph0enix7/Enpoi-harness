import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse } from './mock-adapter.ts'

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

async function harness(adapter: MockAdapter) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

describe('revert-commit surface shadowing', () => {
  it('appends a followup message with the requested surfaceOp replace and sourceEventSeqs', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second'), textResponse('third')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(
      SessionId('revert-commit'),
      { provider: 'mock', model: 'mock' },
    )

    // Turn 1
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // Turn 2
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'world' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // Find the first user message seq
    const firstUser = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')
    expect(firstUser).toBeDefined()
    const atSeq = firstUser!.seq

    // Commit with surfaceOp replace shadowing everything after atSeq
    const commit = createUserMessage({ content: [{ type: 'text', text: 'goodbye' }], source: { kind: 'user' } })
    const nodes = agent.session.surface.nodes
    const startIdx = nodes.indexOf(atSeq)
    const shadowedSeqs = nodes.slice(startIdx)
    const end = nodes[nodes.length - 1]!
    agent.followup(commit, {
      surfaceOp: { op: 'replace', startSeq: atSeq, endSeq: end },
      sourceEventSeqs: shadowedSeqs,
    })
    await waitForIdle(ctx, agent)

    // The commit user/message event must carry the replace surfaceOp
    const commitEvent = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === commit.id)
    expect(commitEvent).toBeDefined()
    expect(commitEvent?.surfaceOp).toEqual({ op: 'replace', startSeq: atSeq, endSeq: end })
    expect(commitEvent?.sourceEventSeqs).toEqual(shadowedSeqs)

    // The derived model surface must contain the commit message and NOT the
    // shadowed span: the reverted-from message (atSeq) and everything after it
    // are replaced by the commit message.
    const derived = agent.session.deriveMessages()
    const derivedTexts = derived
      .filter(m => m.role === 'user')
      .flatMap(m => m.content)
      .filter(b => b.type === 'text')
      .map(b => b.text)
    expect(derivedTexts).toContain('goodbye')
    expect(derivedTexts).not.toContain('hello')
    expect(derivedTexts).not.toContain('world')
  })

  it('appends normally when no surface options are supplied', async () => {
    const adapter = new MockAdapter([textResponse('first')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(
      SessionId('revert-plain'),
      { provider: 'mock', model: 'mock' },
    )
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'plain' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    const userEvent = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')
    expect(userEvent?.surfaceOp).toBe('append')
  })

  it('clears the revert boundary atomically with the shadowing append (clearRevert)', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(
      SessionId('revert-clear'),
      { provider: 'mock', model: 'mock' },
    )

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)

    // Simulate the host: set the boundary at the first user message, then
    // commit with clearRevert.
    const firstUser = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')
    const atSeq = firstUser!.seq
    agent.session.append('revert/state', { fromSeq: atSeq }, { ignorable: true })
    const commit = createUserMessage({ content: [{ type: 'text', text: 'goodbye' }], source: { kind: 'user' } })
    const nodes = agent.session.surface.nodes
    const startIdx = nodes.indexOf(atSeq)
    const shadowedSeqs = nodes.slice(startIdx)
    const end = nodes[nodes.length - 1]!
    agent.followup(commit, {
      surfaceOp: { op: 'replace', startSeq: atSeq, endSeq: end },
      sourceEventSeqs: shadowedSeqs,
      clearRevert: true,
    })
    await waitForIdle(ctx, agent)

    // The boundary must be cleared AFTER the shadowing append, in log order.
    const events = agent.session.snapshotEvents()
    const commitIdx = events.findIndex(e => e.type === 'user/message' && e.data.id === commit.id)
    const clearIdx = events.findIndex(e => e.type === 'revert/state' && e.data.fromSeq === null)
    expect(commitIdx).toBeGreaterThan(-1)
    expect(clearIdx).toBeGreaterThan(commitIdx)
    // The commit event carries the replace surfaceOp.
    expect(events[commitIdx]?.surfaceOp).toEqual({ op: 'replace', startSeq: atSeq, endSeq: end })
    // The derived surface excludes the shadowed span.
    const derivedTexts = agent.session.deriveMessages()
      .filter(m => m.role === 'user')
      .flatMap(m => m.content)
      .filter(b => b.type === 'text')
      .map(b => b.text)
    expect(derivedTexts).toContain('goodbye')
    expect(derivedTexts).not.toContain('hello')
  })

  it('replaces a failed-tail anchor itself from the transcript and the model surface', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second')])
    const ctx = await harness(adapter)
    const seed = Session.create(SessionId('revert-failed-tail-seed'))
    seed.append('turn/start', { turn: 1 })
    seed.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    seed.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    // The provider failed with no surface nodes after its user message: the
    // failed query is the last surface node.
    const failed = createUserMessage({ content: [{ type: 'text', text: 'failed query' }], source: { kind: 'user' } })
    seed.append('user/message', failed, { surfaceOp: 'append' })
    seed.append('turn/start', { turn: 2 })
    seed.append('turn/end', {
      turn: 2,
      reason: { kind: 'error', error: { message: 'provider pool exhausted', code: 'QUOTA' } },
    })
    const failedSeq = seed.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === failed.id)!.seq
    seed.append('revert/state', { fromSeq: failedSeq, cause: 'revert' })
    const { agent } = await ctx.agentLoop.createAgent(ctx, {
      sessionId: SessionId('revert-failed-tail'),
      seed: seed.snapshotEvents(),
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    // The host commit for the empty tail: a replacement spanning exactly the
    // anchor, with the iteration chain anchored at the same seq.
    const commit = createUserMessage({ content: [{ type: 'text', text: 'retry' }], source: { kind: 'user' } })
    agent.followup(commit, {
      surfaceOp: { op: 'replace', startSeq: failedSeq, endSeq: failedSeq },
      sourceEventSeqs: [failedSeq],
      clearRevert: true,
      iteration: { groupAnchor: failedSeq, previousSeq: failedSeq, startSeq: failedSeq, endSeq: failedSeq, cause: 'commit' },
    })
    await waitForIdle(ctx, agent)

    const derivedTexts = agent.session.deriveMessages()
      .filter(m => m.role === 'user')
      .flatMap(m => m.content)
      .filter(b => b.type === 'text')
      .map(b => b.text)
    expect(derivedTexts).toContain('hello')
    expect(derivedTexts).toContain('retry')
    expect(derivedTexts).not.toContain('failed query')
    // The failed anchor leaves the surface; the commit message takes its place.
    expect(agent.session.surface.nodes).not.toContain(failedSeq)
    const commitSeq = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === commit.id)!.seq
    expect(agent.session.surface.nodes).toContain(commitSeq)
  })

  it('writes revert/state with the ignorable envelope marker', async () => {
    const adapter = new MockAdapter([textResponse('first')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(
      SessionId('revert-ignorable'),
      { provider: 'mock', model: 'mock' },
    )
    agent.session.append('revert/state', { fromSeq: 1 }, { ignorable: true })
    const event = agent.session.snapshotEvents().find(e => e.type === 'revert/state')
    expect(event).toBeDefined()
    expect(event?.ignorable).toBe(true)
  })

  it('appends the revert/iteration marker immediately after the replacement with the appended seq', async () => {
    const adapter = new MockAdapter([textResponse('first')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(
      SessionId('revert-iteration-marker'),
      { provider: 'mock', model: 'mock' },
    )
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    const firstUser = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')
    const atSeq = firstUser!.seq
    const nodes = agent.session.surface.nodes
    const end = nodes[nodes.length - 1]!
    agent.session.append('revert/state', { fromSeq: atSeq, cause: 'revert' })
    const commit = createUserMessage({ content: [{ type: 'text', text: 'goodbye' }], source: { kind: 'user' } })
    agent.followup(commit, {
      surfaceOp: { op: 'replace', startSeq: atSeq, endSeq: end },
      sourceEventSeqs: [...nodes.slice(nodes.indexOf(atSeq))],
      clearRevert: true,
      iteration: { groupAnchor: atSeq, previousSeq: atSeq, startSeq: atSeq, endSeq: end, cause: 'commit' },
    })
    await waitForIdle(ctx, agent)

    const events = agent.session.snapshotEvents()
    const commitIdx = events.findIndex(e => e.type === 'user/message' && e.data.id === commit.id)
    expect(commitIdx).toBeGreaterThan(-1)
    // The marker is the very next event: variantSeq is known only at append.
    const marker = events[commitIdx + 1]
    expect(marker?.type).toBe('revert/iteration')
    expect(marker?.ignorable).toBe(true)
    expect(marker?.data).toEqual({
      groupAnchor: atSeq,
      previousSeq: atSeq,
      variantSeq: events[commitIdx]!.seq,
      startSeq: atSeq,
      endSeq: end,
      cause: 'commit',
    })
    // Log-only: the marker never enters the model surface.
    expect(agent.session.surface.nodes).not.toContain(marker!.seq)
  })

})
