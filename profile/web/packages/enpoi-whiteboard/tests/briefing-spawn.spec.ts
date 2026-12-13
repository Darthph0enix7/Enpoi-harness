/**
 * Integration: the real spawn path + the real system prompt.
 *
 * A child created through `ctx.subagents.startActivation` must carry the
 * project briefing in its first model request, while the root keeps the board
 * in its runtime context. This is the behaviour the orchestrator relied on
 * manually before the board became a project briefing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { apply as applyBoard } from '../src/index.ts'

class CaptureAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model })
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ANSWER-FROM-BOARD' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ANSWER-FROM-BOARD' } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function settings() {
  const document: Record<string, unknown> = {
    board: { version: 1, boards: { 'proj-1': { version: 3, text: '# Project\nCODEX-CANARY-421\nVision: one hub.', updatedAt: 1 } } },
  }
  return {
    get: (ns: string) => ns === 'enpoi-orchestration' ? document : undefined,
    describe: () => [{ ns: 'enpoi-orchestration', value: document, revision: 1 }],
    mutate: async () => {},
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('project briefing reaches the spawned child', () => {
  it('puts the board in the child first request and keeps it in the root runtime context', async () => {
    const ctx = new Context()
    const root = mkdtempSync(join(tmpdir(), 'dsh-briefing-'))
    const work = mkdtempSync(join(tmpdir(), 'dsh-briefing-work-'))
    cleanups.push(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(JsonlSessionPersistence, { root })
    ctx.provide('settings', settings())
    ctx.provide('workspaceRegistry', { list: () => [{ id: 'proj-1', path: work }] })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    const adapter = new CaptureAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(AgentLoop, { agents: [] })
    applyBoard(ctx as never, {})

    const parent = await ctx.agentLoop.create(brandString<SessionId>('root-session'), {
      provider: 'mock', model: 'mock',
    }, { cwd: work })

    const rootAssembly = await ctx.systemPrompt.assemble({ agent: parent, session: parent.session, scope: parent })
    expect(rootAssembly.contexts.find(entry => entry.name === 'board')?.text).toContain('### Project briefing board')
    expect(rootAssembly.contexts.find(entry => entry.name === 'board')?.text).toContain('CODEX-CANARY-421')

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'explorer: canary',
      role: 'explorer',
      prompt: [{ type: 'text', text: 'TASK-ONLY: report the canary value.' }],
      parent,
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    await activation.result
    expect(activation.childId).not.toBe(parent.id)

    const childRequest = adapter.requests.find(request => JSON.stringify(request.messages).includes('TASK-ONLY'))
    expect(childRequest).toBeDefined()
    const serialized = JSON.stringify(childRequest!.messages)
    expect(serialized).toContain('## Project briefing')
    expect(serialized).toContain('CODEX-CANARY-421')
    expect(serialized).toContain('board_read')
  })
})
