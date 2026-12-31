/**
 * Side chat: scripted-LLM answers, workspace confinement (including symlinks),
 * bounds and stop, free-model resolution, and the main session log staying
 * byte-identical before and after an ask.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  LlmAdapter,
  createAssistantMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { SideChatService, buildSideChatTools } from '../src/index.ts'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* best effort */ }
  }
})

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(id: string, name: string, args: string): StreamChunk[] {
  const callId = id as ToolCallId
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: args },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: args } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

class ScriptedAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(private readonly script: (options: GenerateOptions, index: number) => StreamChunk[]) {
    super()
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    yield* this.script(options, this.calls.length - 1)
  }
}

class HangingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const signal = options.signal
    return (async function* () {
      if (signal === undefined) throw new Error('hanging adapter needs a signal')
      await new Promise<never>((_resolve, reject) => {
        const stop = (): void => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
        }
        if (signal.aborted) { stop(); return }
        signal.addEventListener('abort', stop, { once: true })
      })
    })()
  }
}

interface Harness {
  readonly ctx: Context
  readonly service: SideChatService
  readonly sessions: SessionStore
  readonly adapter: LlmAdapter
  readonly workspace: string
  readonly sessionId: SessionId
  readonly session: Session
}

function makeHarness(options: {
  readonly adapter: LlmAdapter
  readonly withFreeGroup?: boolean
  readonly serviceConfig?: ConstructorParameters<typeof SideChatService>[1]
  readonly seed?: (session: Session) => void
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'dsh-side-chat-'))
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  const sessions = new SessionStore(ctx)
  ctx.provide('sessionQuery', {
    observeSession: async (id: SessionId) => {
      const live = sessions.get(id)
      if (live === undefined) throw new Error(`session not found: ${id}`)
      return {
        header: live.header,
        events: live.snapshotEvents(),
        [Symbol.dispose]: () => undefined,
      }
    },
  } as never)
  ctx.llm.registerAdapter(['free-provider'], options.adapter)
  if (options.withFreeGroup !== false) {
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free'
        ? { id, links: [{ provider: 'free-provider', model: 'free-model' }] }
        : undefined,
    } as never)
  }
  const sessionId = 'sess-1' as SessionId
  const session = sessions.create(sessionId, { meta: { cwd: workspace } })
  if (options.seed !== undefined) options.seed(session)
  else {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'the secret word is pineapple' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const service = new SideChatService(ctx, options.serviceConfig ?? { timeoutMs: 5000, maxTurns: 3, maxTokens: 256 })
  return { ctx, service, sessions, adapter: options.adapter, workspace, sessionId, session }
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('timeout waiting for condition')
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

describe('sideChat service', () => {
  it('answers using a session log tool and reports the as-of point', async () => {
    const adapter = new ScriptedAdapter((options) => {
      const hasToolResult = options.messages.some(message => message.role === 'tool')
      if (!hasToolResult) {
        return toolCallChunks('call-1', 'search_session_log', JSON.stringify({ query: 'pineapple' }))
      }
      return textChunks('The secret word is pineapple.')
    })
    const harness = makeHarness({ adapter })
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'What is the secret word?' })
    expect(answer.answer).toBe('The secret word is pineapple.')
    expect(answer.provider).toBe('free-provider')
    expect(answer.model).toBe('free-model')
    expect(answer.running).toBe(false)
    expect(answer.asOfSeq).toBe(harness.session.seq - 1)
    expect(adapter.calls).toHaveLength(2)
    const toolMessage = adapter.calls[1]?.messages.find(message => message.role === 'tool')
    expect(toolMessage).toBeDefined()
    expect(JSON.stringify(toolMessage)).toContain('pineapple')
    const threads = await harness.service.threads({ sessionId: harness.sessionId })
    expect(threads).toHaveLength(1)
    expect(threads[0]?.answer).toBe('The secret word is pineapple.')
  })

  it('refuses paths outside the workspace, including through a symlink', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = makeHarness({ adapter })
    const root = join(harness.workspace, '..')
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'outside secret')
    writeFileSync(join(harness.workspace, 'inside.txt'), 'inside text')
    symlinkSync(join(outside, 'secret.txt'), join(harness.workspace, 'link.txt'))
    symlinkSync(outside, join(harness.workspace, 'linkdir'))
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    expect(tools.map(tool => tool.name)).toEqual([
      'read_file', 'list_files', 'search_files', 'search_session_log', 'read_session_log', 'list_subagents',
    ])
    const readFile = tools.find(tool => tool.name === 'read_file')
    const listFiles = tools.find(tool => tool.name === 'list_files')
    const searchFiles = tools.find(tool => tool.name === 'search_files')
    expect(readFile).toBeDefined()
    expect(listFiles).toBeDefined()
    expect(searchFiles).toBeDefined()
    const signal = new AbortController().signal
    await expect((async () => readFile!.execute({ path: '../outside/secret.txt' }, signal))())
      .rejects.toThrow(/outside the session workspace/)
    await expect((async () => readFile!.execute({ path: 'link.txt' }, signal))())
      .rejects.toThrow(/outside the session workspace/)
    await expect((async () => listFiles!.execute({ path: 'linkdir' }, signal))())
      .rejects.toThrow(/outside the session workspace/)
    await expect((async () => searchFiles!.execute({ query: 'secret', path: 'linkdir' }, signal))())
      .rejects.toThrow(/outside the session workspace/)
    const inside = await readFile!.execute({ path: 'inside.txt' }, signal)
    expect(inside).toContain('inside text')
  })

  it('bounds turns and stops a running ask', async () => {
    const looping = new ScriptedAdapter(() => toolCallChunks('call-loop', 'list_files', '{}'))
    const limitHarness = makeHarness({ adapter: looping, serviceConfig: { maxTurns: 1, timeoutMs: 5000 } })
    await expect(limitHarness.service.ask({ sessionId: limitHarness.sessionId, question: 'loop' }))
      .rejects.toMatchObject({ code: 'side-chat/limit' })

    const hanging = new HangingAdapter()
    const stopHarness = makeHarness({ adapter: hanging, serviceConfig: { timeoutMs: 5000, maxParallelAsks: 1 } })
    const pending = stopHarness.service.ask({ sessionId: stopHarness.sessionId, question: 'hang' })
    await waitFor(() => hanging.calls.length > 0)
    const running = await stopHarness.service.threads({ sessionId: stopHarness.sessionId })
    expect(running[0]?.running).toBe(true)
    await expect(stopHarness.service.ask({ sessionId: stopHarness.sessionId, question: 'second' }))
      .rejects.toMatchObject({ code: 'side-chat/busy' })
    expect(await stopHarness.service.stop({ threadId: running[0]!.threadId })).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    expect(await stopHarness.service.close({ threadId: running[0]!.threadId })).toBe(true)
    expect(await stopHarness.service.threads({ sessionId: stopHarness.sessionId })).toHaveLength(0)
  })

  it('returns a typed error when no free model is available', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('should not run'))
    const harness = makeHarness({ adapter, withFreeGroup: false })
    await expect(harness.service.ask({ sessionId: harness.sessionId, question: 'anything' }))
      .rejects.toMatchObject({ code: 'side-chat/no-free-model' })
    expect(adapter.calls).toHaveLength(0)
  })

  it('lets an explicit provider and model win over the free group', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('explicit answer'))
    const harness = makeHarness({ adapter })
    const answer = await harness.service.ask({
      sessionId: harness.sessionId,
      question: 'anything',
      provider: 'free-provider',
      model: 'explicit-model',
    })
    expect(answer.model).toBe('explicit-model')
    expect(adapter.calls[0]?.model).toBe('explicit-model')
    expect(adapter.calls[0]?.chain).toBeUndefined()
  })

  it('leaves the main session log byte-identical when idle', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('idle answer'))
    const harness = makeHarness({ adapter })
    const before = JSON.stringify(harness.session.snapshotEvents())
    await harness.service.ask({ sessionId: harness.sessionId, question: 'anything' })
    const after = JSON.stringify(harness.session.snapshotEvents())
    expect(after).toBe(before)
  })

  it('leaves the main session log byte-identical while its turn is running', async () => {
    const adapter = new ScriptedAdapter((options) => {
      const user = options.messages.find(message => message.role === 'user')
      const text = user === undefined ? '' : JSON.stringify(user)
      if (!text.includes('slow-tool')) return textChunks('missing running call')
      return textChunks('The running tool is slow-tool.')
    })
    const harness = makeHarness({
      adapter,
      seed: (session) => {
        session.append('turn/start', { turn: 1 })
        session.append('step/start', { turn: 1, step: 1 })
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'run the slow tool' }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
        session.append('assistant/message', {
          turn: 1,
          step: 1,
          stream: [],
          message: createAssistantMessage({
            content: [{ type: 'tool-call', id: 'call-running' as ToolCallId, name: 'slow-tool', arguments: '{}' }],
            source: { provider: 'free-provider', model: 'free-model' },
          }),
        }, { surfaceOp: 'append' })
        session.append('tool/call', { turn: 1, step: 1, callId: 'call-running' as ToolCallId, name: 'slow-tool', arguments: '{}' })
      },
    })
    const before = JSON.stringify(harness.session.snapshotEvents())
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'What is running?' })
    const after = JSON.stringify(harness.session.snapshotEvents())
    expect(after).toBe(before)
    expect(answer.answer).toBe('The running tool is slow-tool.')
  })
})
