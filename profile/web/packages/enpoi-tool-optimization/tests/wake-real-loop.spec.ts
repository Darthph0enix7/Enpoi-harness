/**
 * The waking request after a fold against the real agent loop, tool runtime
 * and tool-groups plugin: one plan call, then one request that already carries
 * the smaller tool list and the notice.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, createUserMessage, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { apply as applyToolGroups } from '../../enpoi-tool-groups/src/index.js'
import { apply as applyOptimizer } from '../src/index.ts'
import { PLANNER_SYSTEM_PROMPT } from '../src/prompt.ts'

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

class ScriptedAdapter extends LlmAdapter {
  readonly plans: GenerateOptions[] = []
  readonly requests: GenerateOptions[] = []
  planText: string | undefined = '{"detach":["sessions"],"note":"Chats are not needed."}'
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'main', name: 'main' }])
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const plan = options.system === PLANNER_SYSTEM_PROMPT
    ;(plan ? this.plans : this.requests).push(options)
    if (plan && this.planText === undefined) {
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
    }
    const text = plan ? this.planText! : 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 100_000, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const SESSION_TOOLS = ['peer_sessions', 'peer_find', 'peer_read', 'peer_ask']

async function setup(toolOptimization: Record<string, unknown> = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const document = { toolOptimization: { cooldownMs: 0, ...toolOptimization } }
  const settings = { get: (ns: string) => ns === 'enpoi-orchestration' ? document : undefined }
  ctx.provide('settings', settings as never)
  await mountAgentLoopTestHarness(ctx)
  const adapter = new ScriptedAdapter()
  ctx.llm.registerAdapter(['scripted'], adapter)
  for (const name of ['read', ...SESSION_TOOLS]) {
    ctx.tools.register(defineContentToolFixture({
      name, description: `${name} ${'x'.repeat(8_000)}`, parameters: {}, execute: async () => [{ type: 'text', text: 'ok' }],
    }))
  }
  await ctx.plugin({
    name: 'test:tool-groups', inject: ['tools', 'systemPrompt'],
    apply(inner: Context) { applyToolGroups(inner as never, { seat: 'orchestrator' }, { settings, log: () => {} } as never) },
  } as never)
  await ctx.plugin({
    name: 'test:tool-optimization', inject: ['tools'],
    apply(inner: Context) { applyOptimizer(inner as never, {}, { log: () => {} }) },
  } as never)
  const { agent } = await ctx.agents.create({
    sessionId: 'wake-real' as never,
    meta: { agentPreset: 'orchestrator' },
    agentOptions: { provider: 'scripted', model: 'main' },
  }) as never as { agent: any }
  const send = async (text: string): Promise<void> => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  const fold = (id: string): void => {
    agent.session.append('compaction/start', { compactionId: id, turn: null })
    const first = agent.session.snapshotEvents().find((event: { type: string }) => event.type === 'user/message')
    agent.session.append('compaction/summary', {
      compactionId: id,
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: first.seq, end: first.seq },
      shadowedSeqs: [first.seq],
      shadowedTokenCount: 1,
      provider: 'scripted',
      model: 'main',
    })
    agent.session.append('compaction/end', { compactionId: id, turn: null })
  }
  return { ctx, agent, adapter, send, fold }
}

const toolNames = (request: GenerateOptions): string[] => (request.tools ?? []).map(tool => tool.name)

/** Attach the sessions group the way the model does, then record enough requests for the payback estimate. */
async function warm(h: Awaited<ReturnType<typeof setup>>): Promise<void> {
  await h.send('start')
  const groups = h.ctx.tools.get('tool_groups')
  await groups!.execute({ action: 'attach', group: 'sessions' } as never, { agent: h.agent } as never)
  for (let index = 0; index < 12; index += 1) await h.send(`work ${String(index)}`)
}

describe('waking request on the real loop', () => {
  it('sends one request with the smaller tool list and the notice after one plan', async () => {
    const h = await setup()
    await warm(h)
    expect(toolNames(h.adapter.requests.at(-1)!)).toEqual(expect.arrayContaining(['read', ...SESSION_TOOLS]))
    h.fold('fold-1')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.adapter.plans).toHaveLength(0)

    const before = h.adapter.requests.length
    await h.send('continue')
    expect(h.adapter.plans).toHaveLength(1)
    expect(h.adapter.plans[0]).toMatchObject({ provider: 'scripted', model: 'main' })
    expect(h.adapter.plans[0]!.tools ?? []).toEqual([])
    expect(h.adapter.requests).toHaveLength(before + 1)
    const waking = h.adapter.requests.at(-1)!
    expect(toolNames(waking)).toContain('read')
    for (const name of SESSION_TOOLS) expect(toolNames(waking)).not.toContain(name)
    expect(JSON.stringify(waking.messages)).toContain('Chats are not needed.')

    await h.send('next')
    expect(h.adapter.plans).toHaveLength(1)
    expect(toolNames(h.adapter.requests.at(-1)!)).toEqual(toolNames(waking))
  })

  it('answers with unchanged tools when the plan does not arrive in time', async () => {
    const h = await setup({ wakeTimeoutMs: 50 })
    await warm(h)
    h.adapter.planText = undefined
    h.fold('fold-1')
    const before = h.adapter.requests.length
    await h.send('continue')
    expect(h.adapter.plans).toHaveLength(1)
    expect(h.adapter.requests).toHaveLength(before + 1)
    expect(toolNames(h.adapter.requests.at(-1)!)).toEqual(expect.arrayContaining(SESSION_TOOLS))
  })
})
