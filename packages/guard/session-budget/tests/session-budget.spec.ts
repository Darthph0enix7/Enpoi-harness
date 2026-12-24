import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session'
import SessionBudgetService from '@deepseek-ai/dsh-session-budget'

function call(session: Session, id: string): void {
  const events = session.snapshotEvents()
  const openTurn = events.findLast(event => event.type === 'turn/start')
  const closedTurn = events.findLast(event => event.type === 'turn/end')
  if (openTurn?.type !== 'turn/start' || (closedTurn !== undefined && closedTurn.seq > openTurn.seq)) {
    session.append('turn/start', { turn: 1 })
  }
  const openStep = events.findLast(event => event.type === 'step/start')
  const closedStep = events.findLast(event => event.type === 'step/end')
  if (openStep?.type !== 'step/start' || (closedStep !== undefined && closedStep.seq > openStep.seq)) {
    session.append('step/start', { turn: 1, step: 1 })
  }
  const callId = brandString<ToolCallId>(id)
  session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'echo', arguments: '{}' }],
      source: { provider: 'fixture', model: 'budget' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', {
    turn: 1, step: 1, callId, name: 'echo', arguments: '{}',
  })
}

async function mounted(options: { wallCheckIntervalMs?: number } = {}): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionBudgetService, options)
  return ctx
}

function stubAgents(ctx: Context): string[] {
  const cancelled: string[] = []
  ctx.provide('agents', {
    get: (id: string) => ({ status: 'running', cancel: () => { cancelled.push(id) } }),
  } as never)
  return cancelled
}

describe('SessionBudgetService', () => {
  it('trips a tool-call limit, cancels the running work, and reports the budget terminal', async () => {
    const ctx = await mounted()
    const cancelled = stubAgents(ctx)
    const session = ctx.sessions.create()
    const reached = vi.fn()
    ctx.on('session-budget/reached', reached)
    const handle = ctx.sessionBudgets.attach(session, { toolCalls: 2 })

    call(session, 'c1')
    expect(handle.read().terminal).toBeNull()

    call(session, 'c2')
    const report = handle.read()
    expect(report.terminal).toBe('budget')
    expect(report.limit).toBe('toolCalls')
    expect(report.usage.toolCalls).toBe(2)
    expect(cancelled).toContain(String(session.id))
    await vi.waitFor(() => { expect(reached).toHaveBeenCalledTimes(1) })
  })

  it('counts the subagent tree by default and excludes it when tree is false', async () => {
    const ctx = await mounted()
    const root = ctx.sessions.create()
    const child = ctx.sessions.create(undefined, { meta: { parentSession: root.id, origin: 'subagent', delegationDepth: 1, cwd: '/tmp' } })
    const tree = ctx.sessionBudgets.attach(root, { toolCalls: 2 })
    const single = ctx.sessionBudgets.attach(root, { toolCalls: 2 }, { tree: false })

    call(child, 'c1')

    expect(tree.read().usage.toolCalls).toBe(1)
    expect(tree.read().sessions.map(entry => entry.id)).toContain(String(child.id))
    expect(single.read().usage.toolCalls).toBe(0)
  })

  it('adds a descendant created after the budget was attached', async () => {
    const ctx = await mounted()
    const root = ctx.sessions.create()
    const handle = ctx.sessionBudgets.attach(root, { toolCalls: 2 })
    const child = ctx.sessions.create(undefined, { meta: { parentSession: root.id, origin: 'subagent', delegationDepth: 1, cwd: '/tmp' } })
    const grandchild = ctx.sessions.create(undefined, {
      meta: { parentSession: child.id, origin: 'subagent', delegationDepth: 2, cwd: '/tmp' },
    })

    call(grandchild, 'c1')

    expect(handle.read().usage.toolCalls).toBe(1)
    expect(handle.read().sessions.map(entry => entry.id)).toContain(String(grandchild.id))
  })

  it('reads cumulative token usage from the flat tokenUsage wire value, including cache buckets', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create()
    ctx.provide('sessionQuery', {
      observeSession: async () => ({
        projections: {
          values: {
            tokenUsage: { uncachedInputTokens: 100, outputTokens: 50, cacheReadTokens: 25, cacheWriteTokens: 25 },
          },
        },
        [Symbol.dispose]: () => {},
      }),
    } as never)
    const handle = ctx.sessionBudgets.attach(session, { tokens: 200 })
    session.append('turn/start', { turn: 1 })

    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    await vi.waitFor(() => {
      const report = handle.read()
      expect(report.usage.tokens).toBe(200)
      expect(report.terminal).toBe('budget')
      expect(report.limit).toBe('tokens')
    })
  })

  it('rolls subagent child usage into the parent tree total from durable projections', async () => {
    const ctx = await mounted()
    const root = ctx.sessions.create()
    const child = ctx.sessions.create(undefined, {
      meta: { parentSession: root.id, origin: 'subagent', delegationDepth: 1, cwd: '/tmp' },
    })
    const usage = {
      [String(root.id)]: { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 5 },
      [String(child.id)]: { uncachedInputTokens: 40, outputTokens: 10, cacheReadTokens: 60, cacheWriteTokens: 0 },
    }
    const queried: string[] = []
    ctx.provide('sessionQuery', {
      observeSession: async (id: string) => {
        queried.push(id)
        return { projections: { values: { tokenUsage: usage[id] } }, [Symbol.dispose]: () => {} }
      },
    } as never)
    const handle = ctx.sessionBudgets.attach(root, { tokens: 1000 })

    root.append('turn/start', { turn: 1 })
    root.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    child.append('turn/start', { turn: 1 })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    await vi.waitFor(() => {
      const report = handle.read()
      expect(report.usage.tokens).toBe(535)
      expect(report.sessions.find(entry => entry.id === String(child.id))?.tokens).toBe(110)
      expect(report.sessions.find(entry => entry.id === String(root.id))?.tokens).toBe(425)
      expect(report.terminal).toBeNull()
    })
    expect(new Set(queried)).toEqual(new Set([String(root.id), String(child.id)]))
  })

  it('trips the wall-clock limit on the timer lane', async () => {
    const ctx = await mounted({ wallCheckIntervalMs: 10 })
    const session = ctx.sessions.create()
    const handle = ctx.sessionBudgets.attach(session, { wallMs: 5 })

    await vi.waitFor(() => {
      expect(handle.read().terminal).toBe('budget')
      expect(handle.read().limit).toBe('wallMs')
    })
  })

  it('merges updates and never lowers an already-reached terminal', async () => {
    const ctx = await mounted()
    stubAgents(ctx)
    const session = ctx.sessions.create()
    const handle = ctx.sessionBudgets.attach(session, { toolCalls: 1 })
    call(session, 'c1')
    expect(handle.read().terminal).toBe('budget')

    handle.update({ tokens: 1000 })

    expect(handle.read().terminal).toBe('budget')
    expect(handle.read().limits.tokens).toBe(1000)
    expect(handle.read().limits.toolCalls).toBe(1)
  })

  it('stops enforcing after dispose', async () => {
    const ctx = await mounted()
    const cancelled = stubAgents(ctx)
    const session = ctx.sessions.create()
    const handle = ctx.sessionBudgets.attach(session, { toolCalls: 1 })
    handle.dispose()

    call(session, 'c1')

    expect(handle.read().usage.toolCalls).toBe(0)
    expect(cancelled).toHaveLength(0)
  })

  it('rejects a non-positive limit', async () => {
    const ctx = await mounted()
    const session = ctx.sessions.create()
    expect(() => ctx.sessionBudgets.attach(session, { tokens: 0 })).toThrow(/positive integer/)
  })
})
