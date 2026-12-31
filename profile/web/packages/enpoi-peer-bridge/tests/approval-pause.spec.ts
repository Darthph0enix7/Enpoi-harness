/**
 * Real ApprovalService + UserQuestionService + AgentLoop behavior for a card
 * raised during a tool call that returns early on an approval pause.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { LlmAdapter, ToolCallId, createUserMessage, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'

class ProbeAdapter extends LlmAdapter {
  calls = 0
  holdSecond: Promise<void> | undefined
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'mock', name: 'mock' }])
  }
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    if (this.calls === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: ToolCallId('probe-1'), name: 'probe_tool', argumentsDelta: '{}' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('probe-1'), name: 'probe_tool', arguments: '{}' } }
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (this.holdSecond !== undefined) await this.holdSecond
    const text = 'done'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function setup() {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(UserQuestionService)
  const harness = await mountAgentLoopTestHarness(ctx)
  const adapter = new ProbeAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, harness, adapter }
}

describe('approval pause with the real approval service and agent loop', () => {
  it('keeps an approval card open after the tool returns and the turn ends', async () => {
    const { ctx, harness } = await setup()
    const captured: Record<string, unknown> = {}
    ctx.tools.register(defineContentToolFixture({
      name: 'probe_tool',
      description: 'probe',
      parameters: {},
      execute: async (_args, exec) => {
        captured.execSignal = exec.signal
        const pending = ctx.approval.request({ agent: exec.agent!, toolName: 'peer.exec', reason: 'remote', signal: exec.signal })
        captured.approval = pending
        pending.then(v => { captured.outcome = v }, e => { captured.error = e })
        return [{ type: 'text', text: 'waiting_approval' }]
      },
    }))
    ctx.on('approval/request', (request) => {
      captured.cardSignal = request.signal
      return new Promise<ApprovalOutcome>((resolve) => { captured.resolveCard = resolve as unknown as (value: string) => void })
    })
    const agent = await harness.create(brandString<SessionId>('probe-1'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const turnEnd = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(turnEnd?.type === 'turn/end' ? turnEnd.data.reason : undefined).toEqual({ kind: 'completed' })
    expect(captured.outcome).toBeUndefined()
    expect((captured.cardSignal as AbortSignal).aborted).toBe(false)
    expect((captured.execSignal as AbortSignal).aborted).toBe(false)
    ;(captured.resolveCard as (value: string) => void)('allowed-once')
    await expect(captured.approval as Promise<string>).resolves.toBe('allowed-once')
    expect((captured.cardSignal as AbortSignal).aborted).toBe(true)
    await ctx.fiber.dispose()
  })

  it('aborts the raw exec signal and card when the turn is cancelled', async () => {
    const { ctx, harness, adapter } = await setup()
    const captured: Record<string, unknown> = {}
    const hold = Promise.withResolvers<void>()
    adapter.holdSecond = hold.promise
    ctx.tools.register(defineContentToolFixture({
      name: 'probe_tool',
      description: 'probe',
      parameters: {},
      execute: async (_args, exec) => {
        captured.execSignal = exec.signal
        const pending = ctx.approval.request({ agent: exec.agent!, toolName: 'peer.exec', reason: 'remote', signal: exec.signal })
        captured.approval = pending
        pending.then(v => { captured.outcome = v }, e => { captured.error = e })
        return [{ type: 'text', text: 'waiting_approval' }]
      },
    }))
    ctx.on('approval/request', (request) => {
      captured.cardSignal = request.signal
      return new Promise<ApprovalOutcome>((resolve) => { captured.resolveCard = resolve as unknown as (value: string) => void })
    })
    const agent = await harness.create(brandString<SessionId>('probe-2'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await new Promise(resolve => setTimeout(resolve, 100))
    agent.cancel({ kind: 'user' })
    hold.resolve()
    await agent.whenIdle()
    expect(captured.outcome).toBe('cancelled')
    expect((captured.cardSignal as AbortSignal).aborted).toBe(true)
    expect((captured.execSignal as AbortSignal).aborted).toBe(true)
    await ctx.fiber.dispose()
  })

  it('keeps a card open across turn cancel when it uses a separate card lifetime', async () => {
    const { ctx, harness, adapter } = await setup()
    const captured: Record<string, unknown> = {}
    const cardLifetime = new AbortController()
    const hold = Promise.withResolvers<void>()
    adapter.holdSecond = hold.promise
    ctx.tools.register(defineContentToolFixture({
      name: 'probe_tool',
      description: 'probe',
      parameters: {},
      execute: async (_args, exec) => {
        captured.execSignal = exec.signal
        const pending = ctx.approval.request({ agent: exec.agent!, toolName: 'peer.exec', reason: 'remote', signal: cardLifetime.signal })
        captured.approval = pending
        pending.then(v => { captured.outcome = v }, e => { captured.error = e })
        return [{ type: 'text', text: 'waiting_approval' }]
      },
    }))
    ctx.on('approval/request', (request) => {
      captured.cardSignal = request.signal
      return new Promise<ApprovalOutcome>((resolve) => { captured.resolveCard = resolve as unknown as (value: string) => void })
    })
    const agent = await harness.create(brandString<SessionId>('probe-3'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await new Promise(resolve => setTimeout(resolve, 100))
    agent.cancel({ kind: 'user' })
    hold.resolve()
    await agent.whenIdle()
    expect((captured.execSignal as AbortSignal).aborted).toBe(true)
    expect(captured.outcome).toBeUndefined()
    expect((captured.cardSignal as AbortSignal).aborted).toBe(false)
    cardLifetime.abort()
    await expect(captured.approval as Promise<string>).resolves.toBe('cancelled')
    expect((captured.cardSignal as AbortSignal).aborted).toBe(true)
    await ctx.fiber.dispose()
  })

  it('keeps a question card open after the tool returns and the turn ends', async () => {
    const { ctx, harness } = await setup()
    const captured: Record<string, unknown> = {}
    ctx.tools.register(defineContentToolFixture({
      name: 'probe_tool',
      description: 'probe',
      parameters: {},
      execute: async (_args, exec) => {
        captured.execSignal = exec.signal
        const pending = ctx.userQuestions.ask({
          agent: exec.agent!,
          questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
          signal: exec.signal,
        })
        captured.question = pending
        pending.then(v => { captured.outcome = v }, e => { captured.error = e })
        return [{ type: 'text', text: 'waiting_approval' }]
      },
    }))
    ctx.on('user-questions/request', (request) => {
      captured.cardSignal = request.signal
      return new Promise((resolve) => { captured.resolveCard = resolve })
    })
    const agent = await harness.create(brandString<SessionId>('probe-4'), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(captured.outcome).toBeUndefined()
    expect((captured.cardSignal as AbortSignal).aborted).toBe(false)
    expect((captured.execSignal as AbortSignal).aborted).toBe(false)
    ;(captured.resolveCard as (value: unknown) => void)({ answers: [{ id: 'q1', selected: ['A'] }] })
    await expect(captured.question as Promise<unknown>).resolves.toEqual({ answers: [{ id: 'q1', selected: ['A'] }] })
    await ctx.fiber.dispose()
  })
})
