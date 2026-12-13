/**
 * Append-only request prefix across one compaction epoch.
 *
 * Every later model request must extend the previous one byte-for-byte beyond
 * the appended tail (system unchanged, `tools[]` prefix preserved, messages
 * prefix preserved). A tool attached between turns appends its schema; a
 * runtime-context/checkpoint update appends a message; only a compaction cut
 * may rewrite history. These tests drive the real loop + system-prompt +
 * tool-runtime composition through a recording mock adapter.
 */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'

import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse } from './mock-adapter.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  findCacheBreaks, serializeRequest, toolNames, type SerializedRequest,
} from './request-append-only.ts'

function toolNamed(name: string, description = `the ${name} tool`) {
  return defineContentToolFixture({
    name,
    description,
    parameters: {},
    async execute() {
      return [{ type: 'text', text: name }]
    },
  })
}

function tool(name: string) {
  return toolNamed(name)
}

async function harness(adapter: MockAdapter, tools: readonly string[] = ['alpha', 'mike']) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: 'stable base' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  // `MockAdapter` is not exported as a provider id; the loop uses the config
  // below, and tests register the adapter directly.
  ctx.llm.registerAdapter(['mock'], adapter)
  const disposers = new Map<string, () => void>()
  for (const name of tools) disposers.set(name, ctx.tools.register(tool(name)))
  const agent = await ctx.agentLoop.create(brandString<SessionId>('append-only'), { provider: 'mock', model: 'mock' })
  return { ctx, agent, disposers }
}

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

async function turn(ctx: Context, agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await waitForIdle(ctx, agent)
}

function requests(adapter: MockAdapter): SerializedRequest[] {
  return adapter.requests.map((request: GenerateOptions) => serializeRequest(request))
}

const adapterScript = (count: number) => Array.from({ length: count }, (_, index) => textResponse(`ok ${index}`))

describe('append-only request prefix within one compaction epoch', () => {
  it('appends a newly attached tool schema at the end of tools[] without moving the prefix', async () => {
    const adapter = new MockAdapter(adapterScript(3))
    const { ctx, agent } = await harness(adapter)
    await turn(ctx, agent, 'first')
    const before = requests(adapter)[0]!
    ctx.tools.register(tool('zulu'))
    await turn(ctx, agent, 'second')
    await turn(ctx, agent, 'third')

    const after = requests(adapter)
    expect(findCacheBreaks(after)).toEqual([])
    // The new schema is an appended delta; the previous array is untouched.
    expect(after[1]!.tools.slice(0, before.tools.length)).toEqual(before.tools)
    expect(toolNames(after[1]!).at(-1)).toBe('zulu')
    // Later requests keep that same order.
    expect(toolNames(after[2]!)).toEqual(toolNames(after[1]!))
    await ctx.fiber.dispose()
  })

  it('replaces the retained runtime-context snapshot in place when it changes', async () => {
    // Unlike an appended snapshot, a replacement rewrites the snapshot position,
    // so the cache prefix breaks there; the system/tools head is untouched and
    // stale snapshots stop accumulating. This is the W64b trade-off.
    const adapter = new MockAdapter(adapterScript(3))
    const { ctx, agent } = await harness(adapter)
    let board = 'entry=one'
    ctx.systemPrompt.context({
      name: 'whiteboard',
      order: 140,
      text: () => `Whiteboard\n${board}`,
    })
    await turn(ctx, agent, 'first')
    board = 'entry=two'
    await turn(ctx, agent, 'second')
    board = 'entry=three'
    await turn(ctx, agent, 'third')

    const after = requests(adapter)
    expect(findCacheBreaks(after)).toEqual([1, 2])
    // Exactly one live snapshot: the previous one is replaced, not accumulated.
    const snapshotMessages = after[2]!.messages.filter(message =>
      JSON.stringify(message).includes('Whiteboard'))
    expect(snapshotMessages).toHaveLength(1)
    expect(JSON.stringify(snapshotMessages[0])).toContain('entry=three')
    await ctx.fiber.dispose()
  })

  it('appends a keeper-style checkpoint message at the tail between turns', async () => {
    const adapter = new MockAdapter(adapterScript(2))
    const { ctx, agent } = await harness(adapter)
    await turn(ctx, agent, 'first')
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '### State checkpoint\nvision: ship the context system' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await turn(ctx, agent, 'second')

    const breaks = findCacheBreaks(requests(adapter))
    expect(breaks).toEqual([])
    await ctx.fiber.dispose()
  })

  it('keeps a same-name definition change in its established slot', async () => {
    const adapter = new MockAdapter(adapterScript(2))
    const { ctx, agent, disposers } = await harness(adapter)
    await turn(ctx, agent, 'first')
    const before = toolNames(requests(adapter)[0]!)
    // Replace the definition under the SAME name (retire + re-register). The
    // schema is rebuilt in place; its array position must not move.
    disposers.get('alpha')!()
    ctx.tools.register(toolNamed('alpha', 'the alpha tool, version two'))
    await turn(ctx, agent, 'second')

    const after = requests(adapter)
    // The schema bytes necessarily change, so the prefix diverges at that
    // element; the important part is that the array did not REORDER.
    expect(findCacheBreaks(after)).toEqual([1])
    expect(toolNames(after[1]!)).toEqual(before)
    expect(after[1]!.tools[0]).toMatchObject({ name: 'alpha', description: 'the alpha tool, version two' })
    await ctx.fiber.dispose()
  })

  it('rebuilds the base order only at a compaction cut', async () => {
    const adapter = new MockAdapter(adapterScript(3))
    const { ctx, agent } = await harness(adapter)
    await turn(ctx, agent, 'first')
    ctx.tools.register(tool('zulu'))
    await turn(ctx, agent, 'second')
    // Epoch order is [alpha, mike, zulu] (zulu appended).
    expect(toolNames(requests(adapter)[1]!)).toEqual(['alpha', 'mike', 'zulu'])

    const firstUserSeq = agent.session.surface.nodes.find((seq) => {
      const event = agent.session.eventAt(seq)
      return event?.type === 'user/message'
    })!
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Summary of the earlier turns.' }],
      source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq: firstUserSeq, endSeq: firstUserSeq },
      sourceEventSeqs: [firstUserSeq],
    })
    ctx.tools.register(tool('bravo'))
    await turn(ctx, agent, 'third')

    // The cut rebuilds tools[] from the base (lexicographic) order, so the
    // previously appended `zulu` and the new `bravo` both land canonically.
    expect(toolNames(requests(adapter)[2]!)).toEqual(['alpha', 'bravo', 'mike', 'zulu'])
    await ctx.fiber.dispose()
  })

  it('treats a compaction cut as the only allowed break', async () => {
    const adapter = new MockAdapter(adapterScript(2))
    const { ctx, agent } = await harness(adapter)
    await turn(ctx, agent, 'first')
    const firstUserSeq = agent.session.surface.nodes.find((seq) => {
      const event = agent.session.eventAt(seq)
      return event?.type === 'user/message'
    })!
    // The shape a compaction cut commits: one replacement over an old node.
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Summary of the earlier turn.' }],
      source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq: firstUserSeq, endSeq: firstUserSeq },
      sourceEventSeqs: [firstUserSeq],
    })
    await turn(ctx, agent, 'second')

    const after = requests(adapter)
    // Exactly one break, at the request after the cut.
    expect(findCacheBreaks(after)).toEqual([1])
    await ctx.fiber.dispose()
  })
})
