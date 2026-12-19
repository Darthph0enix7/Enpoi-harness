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
import { TestSessionQuery } from '../../../../../packages/subagent/subagent/tests/test-session-query.ts'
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
  let document: Record<string, unknown> = {
    board: { version: 1, boards: { 'proj-1': { version: 3, text: '# Project\nCODEX-CANARY-421\nVision: one hub.', updatedAt: 1 } } },
  }
  let revision = 1
  return {
    get: (ns: string) => ns === 'enpoi-orchestration' ? document : undefined,
    describe: () => [{ ns: 'enpoi-orchestration', value: document, revision }],
    mutate: async (ns: string, ops: Array<{ path: string[]; value: unknown }>, expected?: number) => {
      if (ns !== 'enpoi-orchestration') throw new Error(`unexpected namespace ${ns}`)
      if (expected !== undefined && expected !== revision) {
        throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
      }
      for (const op of ops) document = { ...document, [op.path.join('.')]: op.value }
      revision += 1
    },
    get document() { return document },
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function until(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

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

  it('installs the briefing provider when the board plugin mounts before the subagent service, includes Keeper state, and re-renders on a later child turn', async () => {
    const ctx = new Context()
    const root = mkdtempSync(join(tmpdir(), 'dsh-briefing-race-'))
    const work = mkdtempSync(join(tmpdir(), 'dsh-briefing-race-work-'))
    cleanups.push(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) })
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(JsonlSessionPersistence, { root })
    const store = settings()
    ctx.provide('settings', store)
    ctx.provide('workspaceRegistry', { list: () => [{ id: 'proj-1', path: work }] })

    // Real profile ordering: whiteboard applies before the subagents service
    // finishes initializing (it awaits its session projections). A one-shot
    // ctx.get('subagents') at install time missed the provider entirely.
    applyBoard(ctx as never, {})
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
    await ctx.plugin(TestSessionQuery)
    const adapter = new CaptureAdapter()
    ctx.llm.registerAdapter(['mock'], adapter)
    await ctx.plugin(AgentLoop, { agents: [] })

    const parent = await ctx.agentLoop.create(brandString<SessionId>('root-race'), {
      provider: 'mock', model: 'mock',
    }, { cwd: work })
    parent.session.append('context/keeper-block', {
      version: { version: 1, createdAt: new Date().toISOString(), body: 'KEEPER-CANARY-777', source: 'keeper' },
    } as never, { ignorable: true })

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'explorer: race',
      role: 'explorer',
      prompt: [{ type: 'text', text: 'RACE-TASK: report the canary value.' }],
      parent,
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    void activation.result.catch(() => {})
    const childAgent = ctx.agents.get(activation.childId)
    expect(childAgent).toBeDefined()
    await childAgent!.whenIdle()

    const first = adapter.requests.find(request => JSON.stringify(request.messages).includes('RACE-TASK'))
    expect(first).toBeDefined()
    const firstText = JSON.stringify(first!.messages)
    expect(firstText).toContain('## Project briefing')
    expect(firstText).toContain('CODEX-CANARY-421')
    expect(firstText).toContain('## Current state')
    expect(firstText).toContain('KEEPER-CANARY-777')

    // Root updates the board; the continuable child's next turn re-renders the
    // dynamic system section with the new board text.
    const write = ctx.tools.get('board_write', parent)
    expect(write).toBeDefined()
    const written = await write!.execute(
      { text: '# Project\nBOARD-V4-CANARY-999\nVision: one hub.', baseVersion: 3 },
      { agent: { session: parent.session } } as never,
    ) as { ok: boolean }
    expect(written.ok).toBe(true)

    const requestsBefore = adapter.requests.length
    await ctx.subagents.sendMessage(parent, activation.childId, [{ type: 'text', text: 'CONTINUE-TASK: report again.' }], {
      signal: new AbortController().signal,
    })
    await until(() => adapter.requests.slice(requestsBefore).some(request => JSON.stringify(request.messages).includes('CONTINUE-TASK')), 'child continuation request')
    const next = adapter.requests.slice(requestsBefore).find(request => JSON.stringify(request.messages).includes('CONTINUE-TASK'))
    expect(JSON.stringify(next!.messages)).toContain('BOARD-V4-CANARY-999')
  })
})
