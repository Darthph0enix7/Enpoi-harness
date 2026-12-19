import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as tool from '../src/index.ts'

const signal = new AbortController().signal
let calls = 0

function call(ctx: Context, name: string, args: unknown, agent: Agent) {
  return executeToolFixture(ctx, {
    signal,
    callId: brandString<ToolCallId>(`child-call-${++calls}`),
    name,
    arguments: args,
    agent,
  })
}

function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

async function setup(seam?: unknown) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  ;(ctx as unknown as { provide(key: string, value: unknown): void }).provide('subagents', { namesOf: () => ({ self: 'lead' }) })
  if (seam !== undefined) (ctx as unknown as { provide(key: string, value: unknown): void }).provide('userQuestions', seam)
  await ctx.plugin(tool)
  const agent = {
    id: brandString<SessionId>('parent-agent'),
    options: {},
    session: { id: 'parent-agent', header: { delegationDepth: 0 }, ownEvents: () => [] },
    model: {},
    inbox: {
      nextTurn: [], nextStep: [], clear() {}, append() {}, prepend() {},
      replace: () => false, remove: () => false, splice: () => [],
    },
    status: 'idle',
    ctx: new Context(),
    send() {}, followup() {}, steer() {}, inject() {}, cancel() {},
    runMaintenance: (task: (s: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as unknown as Agent
  ;(ctx.agents as { enter(agent: Agent): void }).enter(agent)
  return { ctx, agent }
}

describe('answer_child and escalate_to_user tools', () => {
  it('registers both tools with the answer/escalate prompt rule', async () => {
    const { ctx } = await setup({ answerChild: () => ({ childId: 'c', role: 'Fixer' }), escalateChildToUser: async () => ({ childId: 'c', role: 'Fixer' }) })
    for (const name of ['answer_child', 'escalate_to_user']) {
      const schema = ctx.tools.schemas().find(item => item.name === name)
      expect(schema, name).toBeDefined()
      expect(schema?.description).toContain('Answer implementation, codebase, and project-context questions yourself naturally as the user would')
      expect(schema?.description).toContain('escalate anything about the user\'s taste, preferences, alternatives with trade-offs, cost, or irreversible/destructive choices')
    }
  })

  it('answer_child passes the calling parent, childId, and answer to the seam and renders one compact line', async () => {
    const answerChild = vi.fn(() => ({ childId: 'child-1', role: 'Fixer' }))
    const { ctx, agent } = await setup({ answerChild, escalateChildToUser: vi.fn() })
    const result = await call(ctx, 'answer_child', { childId: 'fixer', answer: 'Use the existing helper.\nNo new module.' }, agent)
    expect(result.isError).toBe(false)
    expect(answerChild).toHaveBeenCalledWith(agent, 'fixer', 'Use the existing helper.\nNo new module.')
    expect(text(result)).toBe('Answered Fixer: Use the existing helper. No new module.')
  })

  it('escalate_to_user forwards optional framing and the call signal, rendering the compact line', async () => {
    const escalateChildToUser = vi.fn(async () => ({ childId: 'child-1', role: 'Explorer' }))
    const { ctx, agent } = await setup({ answerChild: vi.fn(), escalateChildToUser })
    const result = await call(ctx, 'escalate_to_user', { childId: 'child-1', framing: 'Needs your call' }, agent)
    expect(result.isError).toBe(false)
    expect(escalateChildToUser).toHaveBeenCalledWith(agent, 'child-1', 'Needs your call', signal)
    expect(text(result)).toBe('Asked you on behalf of Explorer')
  })

  it('fails clearly without a calling agent or without the user-questions seam', async () => {
    const { ctx, agent } = await setup()
    const withoutAgent = await call(ctx, 'answer_child', { childId: 'x', answer: 'y' }, undefined as unknown as Agent)
    expect(withoutAgent.isError).toBe(true)
    expect(text(withoutAgent)).toContain('answer_child requires a calling agent')
    const withoutSeam = await call(ctx, 'answer_child', { childId: 'x', answer: 'y' }, agent)
    expect(withoutSeam.isError).toBe(true)
    expect(text(withoutSeam)).toContain('does not provide child question controls')
  })
})
