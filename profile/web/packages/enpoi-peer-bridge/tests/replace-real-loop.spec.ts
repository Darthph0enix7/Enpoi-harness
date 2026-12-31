/**
 * Replace against the real agent loop: a queued user message starts the next
 * turn right after cancel, so replace must wait for the cancelled turn to end
 * (not for the whole chat to become idle) and must not drop queued messages.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { PeerService } from '@deepseek-ai/dsh-api-peer'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { LlmAdapter, ToolCallId, createUserMessage, type GenerateOptions, type LlmModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { registerTools } from '../src/index.ts'
import { exerciseToolOutput } from '../../../tests/tool-output-schema.ts'

const contexts: Context[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class TestSessionQuery extends SessionQueryEngine {
  initialize(): Promise<void> { return this[Service.init]() }
  override searchSessions(): Promise<never> { return Promise.reject(new Error('not configured')) }
  override searchEvents(): Promise<never> { return Promise.reject(new Error('not configured')) }
}

class HoldAdapter extends LlmAdapter {
  calls = 0
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{ provider, id: 'mock', name: 'mock' }])
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    if (this.calls === 1) {
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: ToolCallId('hold-1'), name: 'hold_tool', argumentsDelta: '{}' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('hold-1'), name: 'hold_tool', arguments: '{}' } }
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    await new Promise<void>((_resolve, reject) => {
      if (options.signal?.aborted === true) { reject(new Error('aborted')); return }
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
}

function provideEmptyWorkspaceRegistry(ctx: Context): void {
  const archivedSessionIds: string[] = []
  ctx.provide('workspaceRegistry', {
    get: () => undefined,
    list: () => [],
    create: async () => { throw new Error('workspace registration is not configured in this test') },
    archiveSession: async (sessionId: string) => { archivedSessionIds.push(sessionId) },
    unarchiveSession: async (sessionId: string) => {
      const index = archivedSessionIds.indexOf(sessionId)
      if (index >= 0) archivedSessionIds.splice(index, 1)
    },
    archivedSessionIds,
  } as never)
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'peer-replace-real-'))
  roots.push(root)
  const pairingsPath = join(root, 'pairings.yaml')
  const cwd = join(root, 'work')
  writeFileSync(pairingsPath, [
    'version: 1',
    'device: serverlocal',
    'pairings:',
    '  - alias: debug',
    '    peer: laptop',
    '    exposure: debug',
    '    debug: true',
    '    insecure: true',
    '    create:',
    `      cwd: ${cwd}`,
    '    allowedWorkspaces:',
    `      - ${root}`,
  ].join('\n'))
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'scripted', model: 'mock' }),
    saveSelection: async () => {},
  } as never)
  ctx.provide('attachments', {
    imageLimits: {
      maxImageBytes: 5 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 100 * 1024 * 1024,
      maxImagePixels: 40_000_000, maxImageDimension: 2000, mediaTypes: ['image/png'],
    },
    admitPromptContent: async (content: readonly unknown[]) => content,
  } as never)
  ctx.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
    retirePrompt: () => {},
  } as never)
  ctx.provide('typert', {
    lookups: { configure: () => () => {} },
    contexts: { configureHost: () => () => {} },
  } as never)
  provideEmptyWorkspaceRegistry(ctx)
  await new TestSessionQuery(ctx).initialize()
  new SessionController(ctx, { listPageSize: 50 }, { wireLogRoot: join(root, 'wire') })
  await ctx.plugin(ApprovalService)
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(TokenMeter)
  const peer = new PeerService(ctx, {
    pairingsPath,
    bindingsPath: join(root, 'peer-state.json'),
    receiptsPath: join(root, 'peer-receipts.json'),
    watchdogMs: 60_000,
    userPriorityMs: 0,
  })
  const adapter = new HoldAdapter()
  ctx.llm.registerAdapter(['scripted'], adapter)
  const holdStarted = Promise.withResolvers<void>()
  ctx.tools.register(defineContentToolFixture({
    name: 'hold_tool',
    description: 'hold the turn until cancelled',
    parameters: {},
    execute: async (_args, exec) => {
      holdStarted.resolve()
      await new Promise<void>((_resolve, reject) => {
        if (exec.signal.aborted) { reject(new Error('aborted')); return }
        exec.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return [{ type: 'text', text: 'done' }]
    },
  }))
  registerTools(ctx, { pairingsPath, waitMs: 300, settleMs: 10, probeIntervalMs: 0 }, {})
  const created = await peer.create({ alias: 'debug' as never, participant: { kind: 'peer', name: 'laptop' }, cwd })
  return { ctx, peer, adapter, sessionId: created.target.sessionId, holdStarted: holdStarted.promise }
}

describe('replace with queued messages on the real agent loop', () => {
  it('waits for the cancelled turn to end, keeps the queued user message, and sends the new message', async () => {
    const { ctx, peer, adapter, sessionId, holdStarted } = await setup()
    await peer.prompt({
      target: { kind: 'session', sessionId },
      participant: { kind: 'peer', name: 'laptop' },
      requestId: 'first-turn' as never,
      content: [{ type: 'text', text: 'first' }],
    }, new AbortController().signal)
    await holdStarted
    const agent = ctx.agents.get(sessionId)
    expect(agent).toBeDefined()
    agent!.followup(createUserMessage({ content: [{ type: 'text', text: 'queued-user' }], source: { kind: 'user' } }))
    const result = await exerciseToolOutput(ctx.tools.get('peer_ask') as never, {
      alias: 'self', sessionId, message: 'replace-me', mode: 'replace', waitMs: 300,
    }, { signal: new AbortController().signal, agent: {} }, 'replace real loop') as Record<string, unknown>
    expect(result.ok).toBe(false)
    expect(result.pending).toBe(true)
    expect(String(result.replaceNote)).toContain('queued messages run before the new message')
    const events = agent!.session.snapshotEvents()
    const texts = events.flatMap((event) => {
      if (event.type !== 'user/message') return []
      const data = event.data as { content?: readonly { type?: string; text?: string }[] }
      return (data.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '')
    })
    expect(texts).toContain('queued-user')
    const queuedTexts = agent!.inbox.nextTurn.flatMap(message => message.content.filter(part => part.type === 'text').map(part => part.text))
    expect(queuedTexts).toContain('replace-me')
    expect(adapter.calls).toBeGreaterThanOrEqual(2)
  })
})
