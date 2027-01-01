/**
 * Side chat: scripted-LLM answers, workspace confinement (including symlinks),
 * bounds and stop, free-model resolution, a not-loaded persisted session, and
 * the main session log staying byte-identical before and after an ask.
 *
 * Session services are real (SessionStore, SessionProjectionRegistry, JSONL
 * persistence, SessionQueryEngine); only the LLM adapter and the optional
 * modelChains registry are scripted.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { isVolatilePath, volatileForm } from '../../../settings/settings/src/schema.ts'
import LlmRuntime, {
  LlmAdapter,
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionSeq,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine, {
  SessionQueryError,
  type SessionEventSearchPage,
  type SessionEventSearchRequest,
  type SessionSearchHit,
  type SessionSearchPage,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import {
  Config,
  SideChatService,
  buildSideChatContext,
  buildSideChatTools,
  eventText,
  fitMessagesToWindow,
  sanitizeSideChatHistory,
} from '../src/index.ts'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch { /* best effort */ }
  }
})

/** Concrete query service over the real observation reader; search is unused here. */
class TestQuery extends SessionQueryEngine {
  override searchSessions(_request: SessionSearchRequest): Promise<SessionSearchPage<SessionSearchHit>> {
    return Promise.resolve({ items: [] })
  }

  override async searchEvents(request: SessionEventSearchRequest): Promise<SessionEventSearchPage> {
    return { session: (await this.readSurface(request.sessionId)).session, items: [] }
  }
}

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

class FailingAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(private readonly failure: Error) { super() }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    throw this.failure
  }
}

class SwitchAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(
    private readonly handlers: Array<(options: GenerateOptions) => AsyncIterable<StreamChunk> | StreamChunk[]>,
  ) {
    super()
  }
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const handler = this.handlers[this.calls.length - 1]
    if (handler === undefined) throw new Error('unexpected adapter call')
    const result = handler(options)
    if (Array.isArray(result)) {
      return (async function* () { yield* result })()
    }
    return result
  }
}

class HangingThenAnswerAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    if (this.calls.length === 1) {
      return (async function* () {
        await new Promise<never>(() => undefined)
      })()
    }
    return (async function* () {
      yield* textChunks('second answer')
    })()
  }
}

class HangingModelAdapter extends ScriptedAdapter {
  override resolveModel(provider: string, model: string): Promise<never> {
    void provider
    void model
    return new Promise<never>(() => undefined)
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
  readonly freeLinks: Array<{ provider: string; model: string }>
}

async function makeHarness(options: {
  readonly adapter: LlmAdapter
  readonly withFreeGroup?: boolean
  readonly withSessionQuery?: boolean
  readonly sessionQueryError?: Error
  readonly serviceConfig?: ConstructorParameters<typeof SideChatService>[1]
  readonly seed?: (session: Session) => void
}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-side-chat-'))
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  void new LlmRuntime(ctx)
  new SessionStore(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  if (options.sessionQueryError !== undefined) {
    ctx.provide('sessionQuery', {
      observeSession: async () => { throw options.sessionQueryError },
    } as never)
  } else if (options.withSessionQuery !== false) {
    await ctx.plugin(TestQuery)
  }
  ctx.llm.registerAdapter(['free-provider'], options.adapter)
  const freeLinks = [{ provider: 'free-provider', model: 'free-model' }]
  if (options.withFreeGroup !== false) {
    ctx.provide('modelChains', {
      resolve: (id: string) => id === 'free' ? { id, links: freeLinks } : undefined,
    } as never)
  }
  const sessionId = 'sess-1' as SessionId
  const session = ctx.sessions.create(sessionId, { meta: { cwd: workspace } })
  if (options.seed !== undefined) options.seed(session)
  else {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'the secret word is pineapple' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const service = new SideChatService(ctx, options.serviceConfig ?? { timeoutMs: 5000, maxTurns: 3, maxTokens: 256 })
  return { ctx, service, sessions: ctx.sessions, adapter: options.adapter, workspace, sessionId, session, freeLinks }
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('timeout waiting for condition')
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

describe('sideChat service', () => {
  it('declares the llm service as a required inject', () => {
    expect(SideChatService.inject).toContain('llm')
  })

  it('answers using a session log tool and reports the as-of point', async () => {
    const adapter = new ScriptedAdapter((options) => {
      const hasToolResult = options.messages.some(message => message.role === 'tool')
      if (!hasToolResult) {
        return toolCallChunks('call-1', 'search_session_log', JSON.stringify({ query: 'pineapple' }))
      }
      return textChunks('The secret word is pineapple.')
    })
    const harness = await makeHarness({ adapter })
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
    const harness = await makeHarness({ adapter })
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
      'read_file', 'list_files', 'search_files', 'search_session_log', 'read_session_log', 'read_session_event', 'list_subagents',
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

  it('bounds turns, times out, and stops a running ask', async () => {
    const looping = new ScriptedAdapter(() => toolCallChunks('call-loop', 'list_files', '{}'))
    const limitHarness = await makeHarness({ adapter: looping, serviceConfig: { maxTurns: 1, timeoutMs: 5000 } })
    await expect(limitHarness.service.ask({ sessionId: limitHarness.sessionId, question: 'loop' }))
      .rejects.toMatchObject({ code: 'side-chat/limit' })

    const hanging = new HangingAdapter()
    const stopHarness = await makeHarness({ adapter: hanging, serviceConfig: { timeoutMs: 5000, maxParallelAsks: 1 } })
    const pending = stopHarness.service.ask({ sessionId: stopHarness.sessionId, question: 'hang' })
    await waitFor(() => hanging.calls.length > 0)
    const running = await stopHarness.service.threads({ sessionId: stopHarness.sessionId })
    expect(running[0]?.running).toBe(true)
    await expect(stopHarness.service.ask({ sessionId: stopHarness.sessionId, question: 'second' }))
      .rejects.toMatchObject({ code: 'side-chat/busy' })
    expect(await stopHarness.service.stop({ threadId: running[0]!.threadId })).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    const stoppedThreads = await stopHarness.service.threads({ sessionId: stopHarness.sessionId })
    expect(stoppedThreads[0]?.turns.at(-1)?.errorCode).toBe('side-chat/stopped')
    expect(await stopHarness.service.close({ threadId: running[0]!.threadId })).toBe(true)
    expect(await stopHarness.service.threads({ sessionId: stopHarness.sessionId })).toHaveLength(0)

    const slow = new HangingAdapter()
    const timeoutHarness = await makeHarness({ adapter: slow, serviceConfig: { timeoutMs: 40 } })
    await expect(timeoutHarness.service.ask({ sessionId: timeoutHarness.sessionId, question: 'slow' }))
      .rejects.toMatchObject({ code: 'side-chat/timeout' })
  })

  it('answers for an archived session through the real workspace service', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('archived answer'))
    const harness = await makeHarness({ adapter })
    await harness.ctx.plugin(Storage)
    await harness.ctx.plugin(StorageJson, { root: join(harness.workspace, '..', 'storage') })
    await harness.ctx.plugin(StorageDomain, { backend: 'json' })
    await harness.ctx.plugin(WorkspaceRegistry)
    await harness.ctx.workspaceRegistry.archiveSession(harness.sessionId)
    expect(harness.ctx.workspaceRegistry.archivedSessionIds).toContain(harness.sessionId)
    const before = JSON.stringify(harness.session.snapshotEvents())
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
    expect(answer.answer).toBe('archived answer')
    expect(JSON.stringify(harness.session.snapshotEvents())).toBe(before)
  })

  it('lists sub-agents running first with latest output, last activity, and omitted count', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    harness.ctx.provide('workingDirectory', {
      get: (session: Session) => session.header.cwd ?? harness.workspace,
      ensure: async () => harness.workspace,
    } as never)
    await harness.ctx.plugin(SubagentRuntime)
    const liveId = 'child-live' as SessionId
    const live = harness.ctx.sessions.create(liveId, { meta: { cwd: harness.workspace } })
    live.append('turn/start', { turn: 1 })
    live.append('step/start', { turn: 1, step: 1 })
    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'live task' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    live.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'live latest output' }],
        source: { provider: 'free-provider', model: 'free-model' },
      }),
    }, { surfaceOp: 'append' })
    const persistedId = 'child-persisted' as SessionId
    const writer = await harness.ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: persistedId,
      createdAt: 1,
      cwd: harness.workspace,
      isSeeded: false,
    })
    await writer.append([
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: SessionSeq(1), time: 1, data: { turn: 1, step: 1 } },
      {
        type: 'user/message', seq: SessionSeq(2), time: 2,
        data: createUserMessage({ content: [{ type: 'text', text: 'persisted task' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
      {
        type: 'assistant/message', seq: SessionSeq(3), time: 3,
        data: {
          turn: 1, step: 1, stream: [],
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'persisted latest output' }],
            source: { provider: 'free-provider', model: 'free-model' },
          }),
        },
        surfaceOp: 'append',
      },
    ])
    await writer.close()
    for (let index = 0; index < 20; index += 1) {
      harness.session.append('subagent/catalog', {
        version: 3,
        childId: `external-${String(index)}` as SessionId,
        childCreatedAt: index + 1,
        mode: 'external',
        label: `external ${String(index)}`,
        name: `agent-${String(index)}`,
      })
    }
    harness.session.append('subagent/catalog', {
      version: 3,
      childId: persistedId,
      childCreatedAt: 30,
      mode: 'continuable',
      label: 'persisted child',
      name: 'agent-persisted',
    })
    harness.session.append('subagent/catalog', {
      version: 3,
      childId: liveId,
      childCreatedAt: 31,
      mode: 'continuable',
      label: 'live child',
      name: 'agent-live',
    })
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    const list = tools.find(tool => tool.name === 'list_subagents')!
    const result = await list.execute({}, new AbortController().signal)
    expect(result).toContain('live latest output')
    expect(result).toContain('persisted latest output')
    expect(result).toContain('running')
    expect(result).toContain('inactive')
    expect(result).toContain('last activity')
    expect(result).toContain('2 more sub-agents omitted')
    expect(result.indexOf('agent-live')).toBeLessThan(result.indexOf('agent-persisted'))
    const aborted = new AbortController()
    aborted.abort()
    await expect(list.execute({}, aborted.signal)).rejects.toThrow(/stopped/i)
  })

  it('aborts running asks and clears threads when the plugin is unloaded', async () => {
    const hanging = new HangingAdapter()
    const harness = await makeHarness({ adapter: hanging, serviceConfig: { timeoutMs: 5000 } })
    const pending = harness.service.ask({ sessionId: harness.sessionId, question: 'q', newThreadId: 'life-1' })
    await waitFor(() => hanging.calls.length > 0)
    await harness.ctx.fiber.dispose()
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    expect(await harness.service.threads({ sessionId: harness.sessionId })).toHaveLength(0)
  })

  it('distinguishes a missing sessionQuery service, a corrupt session, and an unknown session', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const noQuery = await makeHarness({ adapter, withSessionQuery: false })
    await expect(noQuery.service.ask({ sessionId: noQuery.sessionId, question: 'q' }))
      .rejects.toMatchObject({ code: 'side-chat/session-query-unavailable' })

    const harness = await makeHarness({ adapter })
    await expect(harness.service.ask({ sessionId: 'missing-session', question: 'q' }))
      .rejects.toMatchObject({ code: 'side-chat/session-not-found' })

    const corrupt = await makeHarness({
      adapter,
      sessionQueryError: new SessionQueryError('corrupt log', 'SESSION_QUERY_CORRUPT_SESSION'),
    })
    await expect(corrupt.service.ask({ sessionId: corrupt.sessionId, question: 'q' }))
      .rejects.toMatchObject({ code: 'side-chat/session-corrupt' })
  })

  it('respects the timeout when effectiveWindow hangs', async () => {
    const adapter = new HangingModelAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter, serviceConfig: { timeoutMs: 40 } })
    await expect(harness.service.ask({ sessionId: harness.sessionId, question: 'q' }))
      .rejects.toMatchObject({ code: 'side-chat/timeout' })
  })

  it('registers a caller-supplied new thread before awaiting and lets stop cancel it early', async () => {
    const hanging = new HangingAdapter()
    const harness = await makeHarness({ adapter: hanging, serviceConfig: { timeoutMs: 5000 } })
    const pending = harness.service.ask({ sessionId: harness.sessionId, question: 'q', newThreadId: 'ui-thread-1' })
    const threads = await harness.service.threads({ sessionId: harness.sessionId })
    expect(threads).toHaveLength(1)
    expect(threads[0]?.threadId).toBe('ui-thread-1')
    expect(threads[0]?.running).toBe(true)
    expect(await harness.service.stop({ threadId: 'ui-thread-1' })).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
  })

  it('lets close cancel an ask that has not reached the model yet', async () => {
    const hanging = new HangingAdapter()
    const harness = await makeHarness({ adapter: hanging, serviceConfig: { timeoutMs: 5000 } })
    const pending = harness.service.ask({ sessionId: harness.sessionId, question: 'q', newThreadId: 'ui-thread-2' })
    expect(await harness.service.close({ threadId: 'ui-thread-2' })).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    expect(await harness.service.threads({ sessionId: harness.sessionId })).toHaveLength(0)
  })

  it('validates caller-supplied thread ids and refuses ids owned by another session', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('ok'))
    const harness = await makeHarness({ adapter })
    await expect(harness.service.ask({ sessionId: harness.sessionId, question: 'q', newThreadId: 'bad id!' }))
      .rejects.toMatchObject({ code: 'side-chat/invalid-thread-id' })
    await expect(harness.service.ask({ sessionId: harness.sessionId, question: 'q', newThreadId: 'x'.repeat(200) }))
      .rejects.toMatchObject({ code: 'side-chat/invalid-thread-id' })
    await harness.service.ask({ sessionId: harness.sessionId, question: 'q', newThreadId: 'shared-id' })
    const other = harness.ctx.sessions.create('sess-other' as SessionId, { meta: { cwd: harness.workspace } })
    other.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'other' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(harness.service.ask({ sessionId: 'sess-other', question: 'q', newThreadId: 'shared-id' }))
      .rejects.toMatchObject({ code: 'side-chat/thread-exists' })
    await expect(harness.service.ask({ sessionId: 'sess-other', question: 'q', threadId: 'shared-id' }))
      .rejects.toMatchObject({ code: 'side-chat/thread-not-found' })
  })

  it('reports the provider and model that actually answered after chain failover', async () => {
    const failing = new FailingAdapter(new LlmError('rate limited', 'RATE_LIMIT'))
    const backup = new ScriptedAdapter(() => textChunks('backup answer'))
    const harness = await makeHarness({ adapter: failing })
    harness.ctx.llm.registerAdapter(['backup-provider'], backup)
    harness.freeLinks.splice(
      0,
      harness.freeLinks.length,
      { provider: 'free-provider', model: 'free-model' },
      { provider: 'backup-provider', model: 'backup-model' },
    )
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
    expect(answer.answer).toBe('backup answer')
    expect(answer.provider).toBe('backup-provider')
    expect(answer.model).toBe('backup-model')
  })

  it('returns bounded turns with the first question as title and the latest answer separate', async () => {
    const adapter = new ScriptedAdapter((_options, index) => textChunks(`answer-${String(index)}`))
    const harness = await makeHarness({ adapter })
    const first = await harness.service.ask({ sessionId: harness.sessionId, question: 'first question' })
    await harness.service.ask({
      sessionId: harness.sessionId,
      question: 'second question',
      threadId: first.threadId,
    })
    const threads = await harness.service.threads({ sessionId: harness.sessionId })
    expect(threads).toHaveLength(1)
    const view = threads[0]!
    expect(view.question).toBe('first question')
    expect(view.answer).toBe('answer-1')
    expect(view.turns).toHaveLength(2)
    expect(view.turns[0]).toMatchObject({
      question: 'first question',
      answer: 'answer-0',
      provider: 'free-provider',
      model: 'free-model',
      truncated: false,
      running: false,
    })
    expect(view.turns[0]?.asOfSeq).toBe(0)
    expect(typeof view.turns[0]?.time).toBe('number')
    expect(view.turns[1]).toMatchObject({
      question: 'second question',
      answer: 'answer-1',
      running: false,
    })
  })

  it('shows a running or failed follow-up as its own turn without reusing the earlier answer', async () => {
    const adapter = new SwitchAdapter([
      () => textChunks('first answer'),
      options => (async function* () {
        await new Promise<never>((_resolve, reject) => {
          const signal = options.signal
          if (signal?.aborted === true) { reject(new Error('aborted')); return }
          signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      })(),
      () => { throw new LlmError('boom', 'AUTH') },
    ])
    const harness = await makeHarness({ adapter })
    const first = await harness.service.ask({ sessionId: harness.sessionId, question: 'first question' })
    const pending = harness.service.ask({
      sessionId: harness.sessionId,
      question: 'running question',
      threadId: first.threadId,
    })
    await waitFor(() => adapter.calls.length >= 2)
    const runningView = (await harness.service.threads({ sessionId: harness.sessionId }))[0]!
    expect(runningView.answer).toBeUndefined()
    expect(runningView.running).toBe(true)
    expect(runningView.turns).toHaveLength(2)
    expect(runningView.turns[1]).toMatchObject({ question: 'running question', running: true })
    expect(runningView.turns[1]?.answer).toBeUndefined()
    await harness.service.stop({ threadId: first.threadId })
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    const stoppedView = (await harness.service.threads({ sessionId: harness.sessionId }))[0]!
    expect(stoppedView.answer).toBeUndefined()
    expect(stoppedView.error).toMatch(/stopped/i)
    expect(stoppedView.turns[1]).toMatchObject({ question: 'running question', running: false })
    expect(stoppedView.turns[1]?.error).toMatch(/stopped/i)
    expect(stoppedView.turns[0]?.answer).toBe('first answer')

    await expect(harness.service.ask({
      sessionId: harness.sessionId,
      question: 'failed question',
      threadId: first.threadId,
    })).rejects.toMatchObject({ code: 'side-chat/failed' })
    const failedView = (await harness.service.threads({ sessionId: harness.sessionId }))[0]!
    expect(failedView.answer).toBeUndefined()
    expect(failedView.error).toBeDefined()
    expect(failedView.turns).toHaveLength(3)
    expect(failedView.turns[2]).toMatchObject({ question: 'failed question', running: false })
    expect(failedView.turns[2]?.answer).toBeUndefined()
    expect(failedView.turns[2]?.error).toBeDefined()
  })

  it('bounds the turns list in the thread view', async () => {
    const adapter = new ScriptedAdapter((_options, index) => textChunks(`answer-${String(index)}`))
    const harness = await makeHarness({ adapter })
    const first = await harness.service.ask({ sessionId: harness.sessionId, question: 'question 0' })
    for (let index = 1; index <= 20; index += 1) {
      await harness.service.ask({
        sessionId: harness.sessionId,
        question: `question ${String(index)}`,
        threadId: first.threadId,
      })
    }
    const view = (await harness.service.threads({ sessionId: harness.sessionId }))[0]!
    expect(view.turns).toHaveLength(20)
    expect(view.turns[0]?.question).toBe('question 1')
    expect(view.turns.at(-1)?.question).toBe('question 20')
  })

  it('keeps earlier questions and answers across ten follow-ups', async () => {
    const adapter = new ScriptedAdapter((_options, index) => textChunks(`answer-${String(index)}`))
    const harness = await makeHarness({
      adapter,
      seed: (session) => {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'recent activity '.repeat(500) }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      },
    })
    const first = await harness.service.ask({ sessionId: harness.sessionId, question: 'first question' })
    for (let index = 1; index <= 10; index += 1) {
      await harness.service.ask({
        sessionId: harness.sessionId,
        question: `follow-up ${String(index)}`,
        threadId: first.threadId,
      })
    }
    const lastCall = adapter.calls.at(-1)
    expect(lastCall).toBeDefined()
    const serialized = JSON.stringify(lastCall?.messages)
    expect(serialized).toContain('first question')
    expect(serialized).toContain('answer-0')
    expect(serialized.split('## Session summary').length - 1).toBe(1)
  })

  it('does not replay a failed or stopped follow-up question', async () => {
    const failedAdapter = new SwitchAdapter([
      () => textChunks('first answer'),
      () => { throw new LlmError('boom', 'AUTH') },
      () => textChunks('third answer'),
    ])
    const failedHarness = await makeHarness({ adapter: failedAdapter })
    const first = await failedHarness.service.ask({ sessionId: failedHarness.sessionId, question: 'first question' })
    await expect(failedHarness.service.ask({
      sessionId: failedHarness.sessionId,
      question: 'failed question',
      threadId: first.threadId,
    })).rejects.toMatchObject({ code: 'side-chat/failed' })
    await failedHarness.service.ask({
      sessionId: failedHarness.sessionId,
      question: 'third question',
      threadId: first.threadId,
    })
    const failedReplay = JSON.stringify(failedAdapter.calls.at(-1)?.messages)
    expect(failedReplay).toContain('first question')
    expect(failedReplay).toContain('first answer')
    expect(failedReplay).not.toContain('failed question')

    const stoppedAdapter = new SwitchAdapter([
      () => textChunks('first answer'),
      options => (async function* () {
        await new Promise<never>((_resolve, reject) => {
          const signal = options.signal
          if (signal?.aborted === true) { reject(new Error('aborted')); return }
          signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
        })
      })(),
      () => textChunks('after stop'),
    ])
    const stoppedHarness = await makeHarness({ adapter: stoppedAdapter })
    const stoppedFirst = await stoppedHarness.service.ask({ sessionId: stoppedHarness.sessionId, question: 'first question' })
    const pending = stoppedHarness.service.ask({
      sessionId: stoppedHarness.sessionId,
      question: 'stopped question',
      threadId: stoppedFirst.threadId,
    })
    await waitFor(() => stoppedAdapter.calls.length >= 2)
    await stoppedHarness.service.stop({ threadId: stoppedFirst.threadId })
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    await stoppedHarness.service.ask({
      sessionId: stoppedHarness.sessionId,
      question: 'after stop question',
      threadId: stoppedFirst.threadId,
    })
    const stoppedReplay = JSON.stringify(stoppedAdapter.calls.at(-1)?.messages)
    expect(stoppedReplay).toContain('first question')
    expect(stoppedReplay).toContain('first answer')
    expect(stoppedReplay).not.toContain('stopped question')
  })

  it('keeps the full question in every request on a small window with large tool results', async () => {
    const question = 'What is the exact secret phrase in the big file?'
    const adapter = new ScriptedAdapter((_options, index) => {
      if (index === 0) return toolCallChunks('call-big', 'read_file', JSON.stringify({ path: 'big.txt' }))
      return textChunks('done')
    })
    const harness = await makeHarness({
      adapter,
      serviceConfig: { contextWindowTokens: 1200, maxTokens: 100, maxTurns: 1, timeoutMs: 5000 },
      seed: (session) => {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'recent activity '.repeat(500) }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      },
    })
    writeFileSync(join(harness.workspace, 'big.txt'), 'x'.repeat(20_000))
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question })
    expect(answer.answer).toBe('done')
    expect(adapter.calls.length).toBeGreaterThanOrEqual(2)
    for (const call of adapter.calls) {
      expect(JSON.stringify(call.messages)).toContain(question)
    }
  })

  it('rejects a question that is too large for the model window', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('should not run'))
    const harness = await makeHarness({
      adapter,
      serviceConfig: { contextWindowTokens: 300, maxTokens: 100, timeoutMs: 5000 },
    })
    await expect(harness.service.ask({ sessionId: harness.sessionId, question: 'Q'.repeat(5000) }))
      .rejects.toMatchObject({ code: 'side-chat/question-too-large' })
  })

  it('keeps the whole request within the model window on every turn', async () => {
    const adapter = new ScriptedAdapter((options, index) => {
      if (index === 0) return toolCallChunks('call-big', 'read_file', JSON.stringify({ path: 'big.txt' }))
      const chars = JSON.stringify(options.messages).length
        + (options.system?.length ?? 0)
        + JSON.stringify(options.tools ?? []).length
      expect(chars).toBeLessThanOrEqual(2000 * 4)
      const toolMessages = options.messages.filter(message => message.role === 'tool')
      expect(toolMessages.length).toBeGreaterThan(0)
      expect(JSON.stringify(toolMessages)).toContain('omitted')
      const callIds = new Set<string>()
      const resultIds = new Set<string>()
      for (const message of options.messages) {
        if (message.role === 'assistant') {
          for (const block of message.content) if (block.type === 'tool-call') callIds.add(block.id)
        }
        if (message.role === 'tool') resultIds.add(message.toolCallId)
      }
      for (const id of callIds) expect(resultIds.has(id)).toBe(true)
      return textChunks('done')
    })
    const harness = await makeHarness({
      adapter,
      serviceConfig: { contextWindowTokens: 2000, maxTokens: 200, maxTurns: 2, timeoutMs: 5000 },
    })
    writeFileSync(join(harness.workspace, 'big.txt'), 'x'.repeat(20_000))
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
    expect(answer.answer).toBe('done')
  })

  it('marks an answer cut by the output limit as truncated', async () => {
    const adapter = new ScriptedAdapter(() => [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'partial answer' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'partial answer' } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ])
    const harness = await makeHarness({ adapter })
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
    expect(answer.answer).toBe('partial answer')
    expect(answer.truncated).toBe(true)
    const threads = await harness.service.threads({ sessionId: harness.sessionId })
    expect(threads[0]?.truncated).toBe(true)
  })

  it('makes a final no-tools call when the turn limit is reached', async () => {
    const adapter = new ScriptedAdapter((_options, index) => {
      if (index === 0) return toolCallChunks('call-1', 'list_files', '{}')
      return textChunks('best answer from findings')
    })
    const harness = await makeHarness({ adapter, serviceConfig: { maxTurns: 1, timeoutMs: 5000 } })
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
    expect(answer.answer).toBe('best answer from findings')
    expect(adapter.calls).toHaveLength(2)
    expect(adapter.calls[1]?.tools ?? []).toHaveLength(0)
  })

  it('bounds threads per session and in total', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('ok'))
    const harness = await makeHarness({
      adapter,
      serviceConfig: { maxThreadsPerSession: 1, maxThreadsTotal: 2, timeoutMs: 5000 },
    })
    const otherA = harness.ctx.sessions.create('sess-a' as SessionId, { meta: { cwd: harness.workspace } })
    otherA.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'a' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const otherB = harness.ctx.sessions.create('sess-b' as SessionId, { meta: { cwd: harness.workspace } })
    otherB.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'b' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await harness.service.ask({ sessionId: harness.sessionId, question: 'first' })
    await harness.service.ask({ sessionId: harness.sessionId, question: 'second' })
    const own = await harness.service.threads({ sessionId: harness.sessionId })
    expect(own).toHaveLength(1)
    expect(own[0]?.question).toBe('second')

    await harness.service.ask({ sessionId: 'sess-a', question: 'a' })
    await harness.service.ask({ sessionId: 'sess-b', question: 'b' })
    expect(await harness.service.threads({ sessionId: harness.sessionId })).toHaveLength(0)
    expect(await harness.service.threads({ sessionId: 'sess-a' })).toHaveLength(1)
    expect(await harness.service.threads({ sessionId: 'sess-b' })).toHaveLength(1)
  })

  it('exposes the default route as a live setting', () => {
    // Without a volatile field the settings service lists no `side-chat` namespace and refuses every save.
    const form = volatileForm(Config as never)
    expect(form).toBeDefined()
    expect(isVolatilePath(Config as never, ['defaultRoute'])).toBe(true)
    expect(isVolatilePath(Config as never, ['timeoutMs'])).toBe(false)
  })

  it('uses the configured default route for new side chats and refuses a missing group', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('answer'))
    const harness = await makeHarness({ adapter, serviceConfig: { defaultRoute: 'free-provider/free-model', timeoutMs: 5000 } })
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
    expect(answer.model).toBe('free-model')
    const missing = await makeHarness({ adapter, serviceConfig: { defaultRoute: 'gone', timeoutMs: 5000 } })
    await expect(missing.service.ask({ sessionId: missing.sessionId, question: 'q' }))
      .rejects.toMatchObject({ code: 'side-chat/route-unavailable' })
  })

  it('uses a free model when free is chosen, even if the default route is another model', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('answer'))
    const harness = await makeHarness({ adapter, serviceConfig: { defaultRoute: 'paid-provider/paid-model', timeoutMs: 5000 } })
    const answer = await harness.service.ask({ sessionId: harness.sessionId, question: 'q', group: 'free' })
    expect(answer).toMatchObject({ provider: 'free-provider', model: 'free-model' })
    const none = await makeHarness({ adapter, withFreeGroup: false, serviceConfig: { defaultRoute: 'paid-provider/paid-model', timeoutMs: 5000 } })
    await expect(none.service.ask({ sessionId: none.sessionId, question: 'q', group: 'free' }))
      .rejects.toMatchObject({ code: 'side-chat/no-free-model' })
  })

  it('returns a typed error when no free model is available', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('should not run'))
    const harness = await makeHarness({ adapter, withFreeGroup: false })
    await expect(harness.service.ask({ sessionId: harness.sessionId, question: 'anything' }))
      .rejects.toMatchObject({ code: 'side-chat/no-free-model' })
    expect(adapter.calls).toHaveLength(0)
  })

  it('resolves the free group dynamically and lets an explicit route win', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('answer'))
    const harness = await makeHarness({ adapter })
    const first = await harness.service.ask({ sessionId: harness.sessionId, question: 'one' })
    expect(first.model).toBe('free-model')
    harness.freeLinks[0] = { provider: 'free-provider', model: 'free-model-2' }
    const second = await harness.service.ask({ sessionId: harness.sessionId, question: 'two' })
    expect(second.model).toBe('free-model-2')
    const explicit = await harness.service.ask({
      sessionId: harness.sessionId,
      question: 'three',
      provider: 'free-provider',
      model: 'explicit-model',
    })
    expect(explicit.model).toBe('explicit-model')
    expect(adapter.calls.at(-1)?.model).toBe('explicit-model')
    expect(adapter.calls.at(-1)?.chain).toBeUndefined()
    await expect(harness.service.ask({
      sessionId: harness.sessionId,
      question: 'four',
      provider: 'free-provider',
    })).rejects.toMatchObject({ code: 'side-chat/invalid-route' })
  })

  it('continues a thread and drops unanswered tool calls from replayed history', async () => {
    const adapter = new ScriptedAdapter((_options, index) => {
      if (index === 0) return textChunks('first answer')
      return textChunks('second answer')
    })
    const harness = await makeHarness({ adapter })
    const first = await harness.service.ask({ sessionId: harness.sessionId, question: 'first question' })
    const second = await harness.service.ask({
      sessionId: harness.sessionId,
      question: 'follow up',
      threadId: first.threadId,
    })
    expect(second.threadId).toBe(first.threadId)
    expect(second.answer).toBe('second answer')
    const replayed = adapter.calls[1]?.messages ?? []
    expect(replayed.some(message => message.role === 'assistant')).toBe(true)
    expect(JSON.stringify(replayed)).toContain('first answer')
    const threads = await harness.service.threads({ sessionId: harness.sessionId })
    expect(threads).toHaveLength(1)
    expect(threads[0]?.question).toBe('first question')
    await expect(harness.service.ask({
      sessionId: harness.sessionId,
      question: 'missing',
      threadId: 'no-such-thread',
    })).rejects.toMatchObject({ code: 'side-chat/thread-not-found' })

    const callId = 'call-open' as ToolCallId
    const dirty = [
      createUserMessage({ content: [{ type: 'text', text: 'q' }], source: { kind: 'user' } }),
      createAssistantMessage({
        content: [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }],
        source: { provider: 'free-provider', model: 'free-model' },
      }),
      createToolResultMessage({
        callId: 'call-orphan' as ToolCallId,
        content: [{ type: 'text', text: 'orphan' }],
        isError: false,
      }),
    ]
    const clean = sanitizeSideChatHistory(dirty)
    expect(clean).toHaveLength(1)
    expect(clean[0]?.role).toBe('user')
  })

  it('answers for a not-loaded persisted session', async () => {
    const adapter = new ScriptedAdapter((options) => {
      const hasToolResult = options.messages.some(message => message.role === 'tool')
      if (!hasToolResult) {
        return toolCallChunks('call-persisted', 'search_session_log', JSON.stringify({ query: 'mango' }))
      }
      return textChunks('The persisted secret is mango.')
    })
    const harness = await makeHarness({ adapter })
    const persistedId = 'persisted-1' as SessionId
    const writer = await harness.ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id: persistedId,
      createdAt: 1,
      cwd: harness.workspace,
      isSeeded: false,
    })
    await writer.append([{
      type: 'user/message',
      seq: SessionSeq(0),
      time: 2,
      data: createUserMessage({
        content: [{ type: 'text', text: 'the persisted secret is mango' }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    }])
    await writer.close()
    expect(harness.ctx.sessions.get(persistedId)).toBeUndefined()
    const answer = await harness.service.ask({ sessionId: persistedId, question: 'What is the persisted secret?' })
    expect(answer.answer).toBe('The persisted secret is mango.')
    expect(answer.asOfSeq).toBe(0)
    expect(harness.ctx.sessions.get(persistedId)).toBeUndefined()
  })

  it('reads and searches session log ranges including compaction summaries', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const events = [
      ...harness.session.snapshotEvents(),
      {
        type: 'compaction/summary',
        seq: SessionSeq(1),
        time: 3,
        data: {
          compactionId: 'c1',
          summary: 'compacted away the pineapple discussion',
          shadowedRange: { start: 0, end: 0 },
          shadowedSeqs: [0],
          shadowedTokenCount: 10,
          provider: 'free-provider',
          model: 'free-model',
        },
      } as unknown as SessionEvent,
    ]
    expect(eventText(events[1]!)).toContain('pineapple')
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events,
    })
    const readLog = tools.find(tool => tool.name === 'read_session_log')!
    const searchLog = tools.find(tool => tool.name === 'search_session_log')!
    const signal = new AbortController().signal
    const range = await readLog.execute({ from: 0, to: 1 }, signal)
    expect(range).toContain('user/message')
    expect(range).toContain('compaction/summary')
    const found = await searchLog.execute({ query: 'pineapple' }, signal)
    expect(found).toContain('compaction/summary')
  })

  it('reads one event in full with offset and limit, and searches newest first with counts', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const longText = `${'A'.repeat(1000)} needle ${'B'.repeat(1000)}`
    const events = [
      {
        type: 'user/message', seq: SessionSeq(0), time: 1,
        data: createUserMessage({ content: [{ type: 'text', text: 'old needle' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
      {
        type: 'user/message', seq: SessionSeq(1), time: 2,
        data: createUserMessage({ content: [{ type: 'text', text: longText }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
      {
        type: 'user/message', seq: SessionSeq(2), time: 3,
        data: createUserMessage({ content: [{ type: 'text', text: 'new needle' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      },
    ] as unknown as SessionEvent[]
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events,
    })
    const readEvent = tools.find(tool => tool.name === 'read_session_event')!
    const searchLog = tools.find(tool => tool.name === 'search_session_log')!
    const readLog = tools.find(tool => tool.name === 'read_session_log')!
    const signal = new AbortController().signal
    const full = await readEvent.execute({ seq: 1 }, signal)
    expect(full).toContain('A'.repeat(1000))
    expect(full).toContain('B'.repeat(1000))
    const slice = await readEvent.execute({ seq: 1, offset: 1000, limit: 20 }, signal)
    expect(slice).toContain('needle')
    expect(slice).not.toContain('A'.repeat(100))
    const search = await searchLog.execute({ query: 'needle', maxResults: 2 }, signal)
    expect(search).toContain('seq range: 0..2')
    expect(search.indexOf('[2]')).toBeLessThan(search.indexOf('[1]'))
    expect(search).toContain('1 more matches')
    const range = await readLog.execute({ from: 0, to: 2 }, signal)
    expect(range).toContain('seq range: 0..2')
    await expect(readEvent.execute({ seq: 99 }, signal)).rejects.toThrow(/seq range: 0\.\.2/)
  })

  it('refuses and skips sensitive paths after resolving symlinks', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    writeFileSync(join(harness.workspace, '.env'), 'SECRET=1')
    mkdirSync(join(harness.workspace, '.ssh'))
    writeFileSync(join(harness.workspace, '.ssh', 'id_rsa'), 'PRIVATE')
    writeFileSync(join(harness.workspace, 'notes.txt'), 'hello')
    symlinkSync(join(harness.workspace, '.env'), join(harness.workspace, 'env-link.txt'))
    const dshHome = join(harness.workspace, 'dsh-home')
    mkdirSync(dshHome)
    writeFileSync(join(dshHome, 'config.json'), 'dsh data')
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    try {
      const tools = buildSideChatTools({
        ctx: harness.ctx,
        sessionId: harness.sessionId,
        workspace: harness.workspace,
        events: harness.session.snapshotEvents(),
      })
      const readFile = tools.find(tool => tool.name === 'read_file')!
      const listFiles = tools.find(tool => tool.name === 'list_files')!
      const searchFiles = tools.find(tool => tool.name === 'search_files')!
      const signal = new AbortController().signal
      await expect(readFile.execute({ path: '.env' }, signal)).rejects.toThrow(/sensitive/i)
      await expect(readFile.execute({ path: '.ssh/id_rsa' }, signal)).rejects.toThrow(/sensitive/i)
      await expect(readFile.execute({ path: 'env-link.txt' }, signal)).rejects.toThrow(/sensitive/i)
      await expect(readFile.execute({ path: 'dsh-home/config.json' }, signal)).rejects.toThrow(/sensitive/i)
      const listing = await listFiles.execute({}, signal)
      expect(listing).not.toContain('.env')
      expect(listing).not.toContain('.ssh')
      expect(listing).not.toContain('dsh-home')
      expect(listing).toContain('notes.txt')
      const found = await searchFiles.execute({ query: 'SECRET' }, signal)
      expect(found).not.toContain('.env')
      expect(found).toContain('No matches')
      const custom = buildSideChatTools({
        ctx: harness.ctx,
        sessionId: harness.sessionId,
        workspace: harness.workspace,
        events: harness.session.snapshotEvents(),
        sensitivePaths: ['notes.txt'],
      })
      await expect(custom.find(tool => tool.name === 'read_file')!.execute({ path: 'notes.txt' }, signal))
        .rejects.toThrow(/sensitive/i)
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    }
  })

  it('times out and frees the parallel slot when a provider stream ignores abort', async () => {
    const adapter = new HangingThenAnswerAdapter()
    const harness = await makeHarness({
      adapter,
      serviceConfig: { timeoutMs: 50, maxParallelAsks: 1 },
    })
    const started = Date.now()
    await expect(harness.service.ask({
      sessionId: harness.sessionId,
      question: 'hang',
      provider: 'free-provider',
      model: 'free-model',
    })).rejects.toMatchObject({ code: 'side-chat/timeout' })
    expect(Date.now() - started).toBeLessThan(1000)
    const second = await harness.service.ask({
      sessionId: harness.sessionId,
      question: 'second',
      provider: 'free-provider',
      model: 'free-model',
    })
    expect(second.answer).toBe('second answer')
  })

  it('stops and frees the parallel slot when a provider stream ignores abort', async () => {
    const adapter = new HangingThenAnswerAdapter()
    const harness = await makeHarness({
      adapter,
      serviceConfig: { timeoutMs: 5000, maxParallelAsks: 1 },
    })
    const pending = harness.service.ask({
      sessionId: harness.sessionId,
      question: 'hang',
      newThreadId: 'hang-1',
      provider: 'free-provider',
      model: 'free-model',
    })
    await waitFor(() => adapter.calls.length >= 1)
    const started = Date.now()
    expect(await harness.service.stop({ threadId: 'hang-1' })).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    expect(Date.now() - started).toBeLessThan(1000)
    const second = await harness.service.ask({
      sessionId: harness.sessionId,
      question: 'second',
      provider: 'free-provider',
      model: 'free-model',
    })
    expect(second.answer).toBe('second answer')
  })

  it('reports the lines really returned by read_file and how to continue', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const lines = Array.from({ length: 500 }, (_, index) => `line ${String(index + 1)} ${'x'.repeat(190)}`)
    writeFileSync(join(harness.workspace, 'long.txt'), lines.join('\n'))
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    const readFile = tools.find(tool => tool.name === 'read_file')!
    const signal = new AbortController().signal
    const first = await readFile.execute({ path: 'long.txt', limit: 2000 }, signal)
    expect(first.length).toBeLessThanOrEqual(16_000)
    const match = /lines (\d+)-(\d+) of 500/.exec(first)
    expect(match).not.toBeNull()
    const start = Number(match?.[1])
    const end = Number(match?.[2])
    expect(start).toBe(1)
    expect(end).toBeLessThan(200)
    expect(first).toContain(`offset=${String(end + 1)}`)
    const next = await readFile.execute({ path: 'long.txt', offset: end + 1, limit: 2000 }, signal)
    expect(next).toContain(`lines ${String(end + 1)}-`)
  })

  it('reports the seq range really returned by read_session_log and how to continue', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const events = Array.from({ length: 200 }, (_, index) => ({
      type: 'user/message',
      seq: SessionSeq(index),
      time: index,
      data: createUserMessage({
        content: [{ type: 'text', text: `event ${String(index)} ${'y'.repeat(500)}` }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    })) as unknown as SessionEvent[]
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events,
    })
    const readLog = tools.find(tool => tool.name === 'read_session_log')!
    const signal = new AbortController().signal
    const first = await readLog.execute({ from: 0, to: 199 }, signal)
    expect(first.length).toBeLessThanOrEqual(16_000)
    const match = /Showing seq (\d+)\.\.(\d+)/.exec(first)
    expect(match).not.toBeNull()
    const start = Number(match?.[1])
    const end = Number(match?.[2])
    expect(start).toBe(0)
    expect(end).toBeLessThan(199)
    expect(first).toContain(`from=${String(end + 1)}`)
    const next = await readLog.execute({ from: end + 1, to: 199 }, signal)
    expect(next).toContain(`Showing seq ${String(end + 1)}..`)
  })

  it('redacts private key blocks and redacts before clipping', async () => {
    const secret = 'sk-abcdefghijklmnop'
    const adapter = new ScriptedAdapter((options) => {
      const user = options.messages.find(message => message.role === 'user')
      const text = JSON.stringify(user)
      expect(text).not.toContain('sk-abcdefgh')
      expect(text).toContain('[redacted]')
      return textChunks('ok')
    })
    const harness = await makeHarness({
      adapter,
      seed: (session) => {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: `${'x'.repeat(389)} ${secret}` }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      },
    })
    const keyBlock = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
    const cutBlock = '-----BEGIN OPENSSH PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END OPENSSH PRIV'
    writeFileSync(join(harness.workspace, 'notes.txt'), `${'x'.repeat(229)} ${secret}\n${keyBlock}\n${cutBlock}\n`)
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    const readFile = tools.find(tool => tool.name === 'read_file')!
    const searchFiles = tools.find(tool => tool.name === 'search_files')!
    const signal = new AbortController().signal
    const file = await readFile.execute({ path: 'notes.txt' }, signal)
    expect(file).not.toContain('MIIEow')
    expect(file).not.toContain('sk-abcdefgh')
    expect(file).toContain('[redacted]')
    const foundKey = await searchFiles.execute({ query: 'MIIEow' }, signal)
    expect(foundKey).not.toContain('MIIEow')
    const foundLine = await searchFiles.execute({ query: 'xxxx' }, signal)
    expect(foundLine).not.toContain('sk-abcdefgh')
    expect(foundLine).toContain('[redacted]')

    const events = [{
      type: 'user/message',
      seq: SessionSeq(0),
      time: 1,
      data: createUserMessage({
        content: [{ type: 'text', text: `${'x'.repeat(229)} ${secret}\n${keyBlock}\n${cutBlock}` }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    }] as unknown as SessionEvent[]
    const logTools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events,
    })
    const logSearch = logTools.find(tool => tool.name === 'search_session_log')!
    const logRead = logTools.find(tool => tool.name === 'read_session_log')!
    const logEvent = logTools.find(tool => tool.name === 'read_session_event')!
    const logFoundKey = await logSearch.execute({ query: 'MIIEow' }, signal)
    expect(logFoundKey).not.toContain('MIIEow')
    const logFoundLine = await logSearch.execute({ query: 'xxxx' }, signal)
    expect(logFoundLine).not.toContain('sk-abcdefgh')
    expect(logFoundLine).toContain('[redacted]')
    const logRange = await logRead.execute({ from: 0, to: 0 }, signal)
    expect(logRange).not.toContain('MIIEow')
    expect(logRange).not.toContain('sk-abcdefgh')
    const logFull = await logEvent.execute({ seq: 0 }, signal)
    expect(logFull).not.toContain('MIIEow')
    expect(logFull).not.toContain('sk-abcdefgh')
    await harness.service.ask({ sessionId: harness.sessionId, question: 'q' })
  })

  it('checks absolute folder patterns without blocking ordinary parent names', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const base = join(harness.workspace, '..')
    const sshWorkspace = join(base, '.ssh', 'project')
    mkdirSync(sshWorkspace, { recursive: true })
    writeFileSync(join(sshWorkspace, 'notes.txt'), 'ssh notes')
    const gcloudWorkspace = join(base, '.config', 'gcloud', 'project')
    mkdirSync(gcloudWorkspace, { recursive: true })
    writeFileSync(join(gcloudWorkspace, 'notes.txt'), 'gcloud notes')
    const credentialsWorkspace = join(base, 'credentials', 'project')
    mkdirSync(credentialsWorkspace, { recursive: true })
    writeFileSync(join(credentialsWorkspace, 'notes.txt'), 'credentials notes')
    const cookiesWorkspace = join(base, 'cookies', 'project')
    mkdirSync(cookiesWorkspace, { recursive: true })
    writeFileSync(join(cookiesWorkspace, 'notes.txt'), 'cookies notes')
    const signal = new AbortController().signal
    for (const workspace of [sshWorkspace, gcloudWorkspace]) {
      const tools = buildSideChatTools({
        ctx: harness.ctx,
        sessionId: harness.sessionId,
        workspace,
        events: harness.session.snapshotEvents(),
      })
      const readFile = tools.find(tool => tool.name === 'read_file')!
      const listFiles = tools.find(tool => tool.name === 'list_files')!
      const searchFiles = tools.find(tool => tool.name === 'search_files')!
      await expect(readFile.execute({ path: 'notes.txt' }, signal)).rejects.toThrow(/sensitive/i)
      await expect(listFiles.execute({}, signal)).rejects.toThrow(/sensitive/i)
      await expect(searchFiles.execute({ query: 'notes' }, signal)).rejects.toThrow(/sensitive/i)
    }
    for (const workspace of [credentialsWorkspace, cookiesWorkspace]) {
      const tools = buildSideChatTools({
        ctx: harness.ctx,
        sessionId: harness.sessionId,
        workspace,
        events: harness.session.snapshotEvents(),
      })
      const readFile = tools.find(tool => tool.name === 'read_file')!
      const content = await readFile.execute({ path: 'notes.txt' }, signal)
      expect(content).toContain('notes')
    }
  })

  it('redacts secrets in tool output, log text, and built context', async () => {
    const secret = 'sk-abcdefghijklmnop'
    const adapter = new ScriptedAdapter((options) => {
      const user = options.messages.find(message => message.role === 'user')
      expect(JSON.stringify(user)).not.toContain(secret)
      expect(JSON.stringify(user)).toContain('[redacted]')
      return textChunks('ok')
    })
    const harness = await makeHarness({
      adapter,
      seed: (session) => {
        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: `my key is ${secret}` }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
      },
    })
    writeFileSync(join(harness.workspace, 'key.txt'), `token ${secret}`)
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    const readFile = tools.find(tool => tool.name === 'read_file')!
    const searchLog = tools.find(tool => tool.name === 'search_session_log')!
    const readEvent = tools.find(tool => tool.name === 'read_session_event')!
    const signal = new AbortController().signal
    const file = await readFile.execute({ path: 'key.txt' }, signal)
    expect(file).not.toContain(secret)
    expect(file).toContain('[redacted]')
    const log = await searchLog.execute({ query: 'key' }, signal)
    expect(log).not.toContain(secret)
    expect(log).toContain('[redacted]')
    const event = await readEvent.execute({ seq: 0 }, signal)
    expect(event).not.toContain(secret)
    expect(event).toContain('[redacted]')
    await harness.service.ask({ sessionId: harness.sessionId, question: 'what is the key?' })
  })

  it('does not block the event loop during a large file search and reports cut-short', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const tree = join(harness.workspace, 'big')
    mkdirSync(tree, { recursive: true })
    const buf = Buffer.alloc(100 * 1024, 65)
    for (let i = 0; i < 800; i += 1) writeFileSync(join(tree, `f${i}.txt`), buf)
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    const search = tools.find(tool => tool.name === 'search_files')!
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 5)
    try {
      const result = await search.execute({ query: 'zzz-no-match', path: 'big' }, new AbortController().signal)
      expect(result).toMatch(/cut short/i)
    } finally {
      clearInterval(timer)
    }
    expect(ticks).toBeGreaterThanOrEqual(2)
  })

  it('does not block the event loop while searching a large session log', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const events = Array.from({ length: 100_000 }, (_, index) => ({
      type: 'user/message',
      seq: SessionSeq(index),
      time: index,
      data: createUserMessage({
        content: [{ type: 'text', text: `event ${String(index)} ${'x'.repeat(200)}` }],
        source: { kind: 'user' },
      }),
      surfaceOp: 'append',
    })) as unknown as SessionEvent[]
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events,
    })
    const search = tools.find(tool => tool.name === 'search_session_log')!
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 5)
    try {
      const result = await search.execute({ query: 'event 99999' }, new AbortController().signal)
      expect(result).toContain('99999')
    } finally {
      clearInterval(timer)
    }
    expect(ticks).toBeGreaterThanOrEqual(2)
  })

  it('checks the abort signal between files during a search', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('unused'))
    const harness = await makeHarness({ adapter })
    const tree = join(harness.workspace, 'big')
    mkdirSync(tree, { recursive: true })
    const buf = Buffer.alloc(10 * 1024, 65)
    for (let i = 0; i < 3000; i += 1) writeFileSync(join(tree, `f${i}.txt`), buf)
    const tools = buildSideChatTools({
      ctx: harness.ctx,
      sessionId: harness.sessionId,
      workspace: harness.workspace,
      events: harness.session.snapshotEvents(),
    })
    const search = tools.find(tool => tool.name === 'search_files')!
    const controller = new AbortController()
    setTimeout(() => { controller.abort() }, 5)
    await expect(search.execute({ query: 'zzz-no-match', path: 'big' }, controller.signal))
      .rejects.toThrow(/stopped/i)
  })

  it('stops an ask while its search tool is running', async () => {
    const adapter = new ScriptedAdapter(() => toolCallChunks('call-search', 'search_files', JSON.stringify({ query: 'zzz-no-match', path: 'big' })))
    const harness = await makeHarness({ adapter })
    const tree = join(harness.workspace, 'big')
    mkdirSync(tree, { recursive: true })
    const buf = Buffer.alloc(10 * 1024, 65)
    for (let i = 0; i < 3000; i += 1) writeFileSync(join(tree, `f${i}.txt`), buf)
    const pending = harness.service.ask({ sessionId: harness.sessionId, question: 'search' })
    await waitFor(() => adapter.calls.length > 0)
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
    const threads = await harness.service.threads({ sessionId: harness.sessionId })
    const started = Date.now()
    expect(await harness.service.stop({ threadId: threads[0]!.threadId })).toBe(true)
    await expect(pending).rejects.toMatchObject({ code: 'side-chat/stopped' })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('leaves the main session log byte-identical when idle', async () => {
    const adapter = new ScriptedAdapter(() => textChunks('idle answer'))
    const harness = await makeHarness({ adapter })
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
    const harness = await makeHarness({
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

describe('question survives window fitting', () => {
  it.each([
    ['a plain question', 'Why did the build fail?', 'Why did the build fail?'],
    ['a question containing a secret', 'Why does password=hunter2secret fail on login?', 'fail on login?'],
    ['a question containing the question heading', 'Explain this:\n## Question\nWhy did it fail?', 'Explain this:\n## Question\nWhy did it fail?'],
    ['a question with a cut-off private key', 'Is this valid?\n-----BEGIN PRIVATE KEY-----\nabc', 'Is this valid?'],
  ])('keeps %s', (_name, question, kept) => {
    const context = buildSideChatContext({ events: [], question, contextWindowTokens: 3000 })
    expect(context.user.endsWith(context.question)).toBe(true)
    expect(context.user).not.toContain('hunter2secret')
    const user = context.user.replace('(no recent activity)', 'x'.repeat(9000))
    const messages = [
      createUserMessage({ content: [{ type: 'text', text: user }], source: { kind: 'user' } }),
      createAssistantMessage({
        content: [{ type: 'text', text: 'y'.repeat(6000) }],
        source: { provider: 'free-provider', model: 'free-model' },
      }),
      createUserMessage({ content: [{ type: 'text', text: 'Answer now.' }], source: { kind: 'user' } }),
    ]
    fitMessagesToWindow(messages, 'system', [], 2000, 512, context.question)
    const texts = messages.flatMap(message => message.content.map(block => block.type === 'text' ? block.text : ''))
    expect(texts.some(text => text.includes(kept))).toBe(true)
    expect(texts).toContain('Answer now.')
  })
})
