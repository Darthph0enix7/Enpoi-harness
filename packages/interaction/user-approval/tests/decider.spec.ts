import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService, { type ApprovalDecider, type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'

function fakeAgent(ctx: Context): Agent {
  const session = ctx.sessions.create()
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'seed' }] }), { surfaceOp: 'append' })
  return { session } as Agent
}

async function mounted(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(ApprovalService)
  return ctx
}

/** A local answerer that never resolves until its dispatched signal aborts. */
function park(ctx: Context): void {
  ctx.on('approval/request', (request: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
    request.signal?.addEventListener('abort', () => reject(request.signal?.reason), { once: true })
  }))
}

function localAnswer(outcome: 'allowed-once' | 'rejected' | 'unavailable', delayMs = 0): (ctx: Context) => void {
  return (ctx) => {
    ctx.on('approval/request', async () => {
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
      return outcome
    })
  }
}

function decider(overrides: Partial<ApprovalDecider> = {}): ApprovalDecider & { seen: unknown[]; closed: unknown[] } {
  const seen: unknown[] = []
  const closed: unknown[] = []
  return {
    id: 'test',
    match: () => true,
    onAsk: async () => ({ kind: 'approval', outcome: 'allow-once' }),
    onClosed: (report) => { closed.push(report) },
    seen,
    closed,
    ...overrides,
  }
}

describe('ApprovalDeciderService', () => {
  it('wins a parked local chain with allow-once and reports the decider', async () => {
    const ctx = await mounted()
    const d = decider({ onAsk: async (ask) => { d.seen.push(ask); return { kind: 'approval', outcome: 'allow-once' } } })
    ctx.effect(() => ctx.approvals.registerDecider(d))
    park(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
    expect(d.seen).toHaveLength(1)
    expect(d.closed).toEqual([expect.objectContaining({ by: 'decider', outcome: 'allow-once' })])
  })

  it('never lets a decider answer a host-level exec ask', async () => {
    const ctx = await mounted()
    const d = decider({ onAsk: async (ask) => { d.seen.push(ask); return { kind: 'approval', outcome: 'allow-once' } } })
    ctx.effect(() => ctx.approvals.registerDecider(d))
    localAnswer('rejected')(ctx)
    const agent = fakeAgent(ctx)
    const outcome = await ctx.waterfall(
      scopeTarget(agent, agent),
      'approval/request',
      { agent, toolName: 'peer.exec', peerExec: true } as never,
      () => Promise.resolve<ApprovalOutcome>('unavailable'),
    )
    expect(outcome).toBe('rejected')
    expect(d.seen).toHaveLength(0)
  })

  it('lets the local human win and discards a late decider answer', async () => {
    const ctx = await mounted()
    const d = decider({
      onAsk: async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
        return { kind: 'approval', outcome: 'deny' }
      },
    })
    ctx.effect(() => ctx.approvals.registerDecider(d))
    localAnswer('allowed-once')(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
    expect(d.closed).toEqual([expect.objectContaining({ by: 'local', outcome: 'allow-once' })])
  })

  it('maps deny to rejected', async () => {
    const ctx = await mounted()
    ctx.effect(() => ctx.approvals.registerDecider(decider({ onAsk: async () => ({ kind: 'approval', outcome: 'deny' }) })))
    park(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('rejected')
  })

  it('never grants allowed-always: a rogue outcome abstains and the local chain decides', async () => {
    const ctx = await mounted()
    ctx.effect(() => ctx.approvals.registerDecider(decider({
      // Deliberately outside the closed vocabulary.
      onAsk: async () => ({ kind: 'approval', outcome: 'allowed-always' }) as never,
    })))
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('unavailable')
  })

  it('fails closed to the local chain when the decider is down', async () => {
    const ctx = await mounted()
    const onAsk = vi.fn(async () => { throw new Error('hub down') })
    ctx.effect(() => ctx.approvals.registerDecider(decider({ onAsk })))
    localAnswer('allowed-once')(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
    expect(onAsk).toHaveBeenCalledTimes(1)
  })

  it('defers to the local chain after its deadline by default', async () => {
    const ctx = await mounted()
    ctx.effect(() => ctx.approvals.registerDecider(decider({
      onAsk: async () => new Promise(() => {}),
      timeoutMs: 10,
      timeoutOutcome: 'defer',
    })))
    localAnswer('allowed-once')(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
  })

  it('resolves the configured timeout outcome when no local answer arrives', async () => {
    const ctx = await mounted()
    ctx.effect(() => ctx.approvals.registerDecider(decider({
      onAsk: async () => new Promise(() => {}),
      timeoutMs: 10,
      timeoutOutcome: 'deny',
    })))
    park(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('rejected')
  })

  it('does not run for a session its match rejects', async () => {
    const ctx = await mounted()
    const onAsk = vi.fn(async () => ({ kind: 'approval', outcome: 'deny' }) as const)
    ctx.effect(() => ctx.approvals.registerDecider(decider({ match: () => false, onAsk })))
    localAnswer('allowed-once')(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
    expect(onAsk).not.toHaveBeenCalled()
  })

  it('answers a structured question and reports the decider', async () => {
    const ctx = await mounted()
    const d = decider({
      onAsk: async () => ({ kind: 'question', answers: [{ id: 'q', selected: ['yes'] }] }),
    })
    ctx.effect(() => ctx.approvals.registerDecider(d))
    await expect(ctx.userQuestions.ask({ questions: [{ id: 'q', question: 'Proceed?' }] }))
      .resolves.toEqual({ answers: [{ id: 'q', selected: ['yes'] }] })
    expect(d.closed).toEqual([expect.objectContaining({ by: 'decider' })])
  })

  it('lets a local question answerer win over a slower decider', async () => {
    const ctx = await mounted()
    const d = decider({
      onAsk: async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
        return { kind: 'question', answers: [{ id: 'q', selected: ['decider'] }] }
      },
    })
    ctx.effect(() => ctx.approvals.registerDecider(d))
    ctx.on('user-questions/request', async () => ({ answers: [{ id: 'q', selected: ['local'] }] }))
    await expect(ctx.userQuestions.ask({ questions: [{ id: 'q', question: 'Proceed?' }] }))
      .resolves.toEqual({ answers: [{ id: 'q', selected: ['local'] }] })
    expect(d.closed).toEqual([expect.objectContaining({ by: 'local' })])
  })

  it('rejects when both the decider and the local chain have no answer', async () => {
    const ctx = await mounted()
    ctx.effect(() => ctx.approvals.registerDecider(decider({ onAsk: async () => undefined })))

    await expect(ctx.userQuestions.ask({ questions: [{ id: 'q', question: 'Proceed?' }] }))
      .rejects.toThrow(/no user-questions answerer/)
  })

  it('removes the decider on disposal', async () => {
    const ctx = await mounted()
    const onAsk = vi.fn(async () => ({ kind: 'approval', outcome: 'deny' }) as const)
    const disposer = ctx.approvals.registerDecider(decider({ onAsk }))
    disposer()
    localAnswer('allowed-once')(ctx)
    const agent = fakeAgent(ctx)

    await expect(ctx.approval.request({ agent, toolName: 'echo' })).resolves.toBe('allowed-once')
    expect(onAsk).not.toHaveBeenCalled()
  })
})
