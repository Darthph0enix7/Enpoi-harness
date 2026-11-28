import { homedir } from 'node:os'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { foldSurface, Session, type SessionId } from '@deepseek-ai/dsh-session'
import * as commandFeedback from '@deepseek-ai/dsh-command-feedback'
import type { FeedbackRecord } from '@deepseek-ai/dsh-command-feedback/types'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { unsupportedModel, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'

const { USER_ID, getOrCreateAnonymousUserId } = vi.hoisted(() => {
  const USER_ID = '01234567-89ab-4cde-8f01-23456789abcd'
  return { USER_ID, getOrCreateAnonymousUserId: vi.fn(() => USER_ID) }
})

vi.mock('@deepseek-ai/dsh-anonymous-user-id', () => ({
  getOrCreateAnonymousUserId,
}))

beforeEach(() => getOrCreateAnonymousUserId.mockClear())

interface Harness {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: Session
  readonly plugin: Awaited<ReturnType<Context['plugin']>>
}

/** Build a live idle agent over a store-owned session, as an app's spine does. */
function stubAgent(ctx: Context, id: string): { agent: Agent; session: Session } {
  const session = ctx.sessions.create(brandString<SessionId>(id))
  let status: AgentStatus = 'idle'
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    ctx: new Context(),
    get status() { return status },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() { status = 'idle' },
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  return { agent, session }
}

async function harness(): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SessionStore)
  const plugin = await ctx.plugin(commandFeedback)
  const { agent, session } = stubAgent(ctx, `command-feedback-${Math.random()}`)
  await ctx.agents.register(agent)
  return { ctx, agent, session, plugin }
}

/** Execute `/feedback` through the same registry boundary as a UI adapter. */
async function run(test: Harness, suffix = ''): Promise<{ kind: string; text?: string }> {
  const settled = await test.ctx.commands.execute(
    test.agent,
    `/feedback${suffix}`,
    [],
    new AbortController().signal,
  )
  if (settled === undefined) throw new Error('feedback command was not registered')
  return settled.result
}

/** Authoritative feedback payloads in log order. */
function feedbackRecords(session: Session): FeedbackRecord[] {
  return session.snapshotEvents()
    .filter(event => event.type === 'feedback/record')
    .map(event => event.data)
}

/** The text of each authoritative feedback payload in log order. */
function feedbackTexts(session: Session): (string | undefined)[] {
  return feedbackRecords(session).map(record => record.text)
}

describe('@deepseek-ai/dsh-command-feedback registration', () => {
  it('registers one global command with Loader-safe exports and disposes it', async () => {
    const test = await harness()
    expect(commandFeedback.name).toBe('command-feedback')
    expect(commandFeedback.inject).toEqual(['commands'])
    expect('default' in commandFeedback).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(commandFeedback)).toBe(commandFeedback)

    expect(test.ctx.commands.list(test.agent)).toContainEqual({
      definitionId: '@deepseek-ai/dsh-command-feedback',
      name: 'feedback',
      description: 'Record feedback about this session',
      input: { hint: '<text>' },
    })
    expect(test.ctx.commands.find(test.agent, 'feedback')).toMatchObject({ recordInput: false })

    await test.plugin.dispose()
    expect(test.ctx.commands.find(test.agent, 'feedback')).toBeUndefined()
  })
})

describe('sessionFeedback Host Remote', () => {
  it('publishes the exact Gateway namespace and Remote method name', async () => {
    const test = await harness()
    const binding = test.ctx.sessionFeedback.typertRemote
    expect(binding.serviceKey).toBe('sessionFeedback')
    expect(binding.namespace).toBe('sessionFeedback')
    expect(remoteMethods(test.ctx.sessionFeedback)).toEqual([
      { method: 'record', invocation: { kind: 'direct' } },
    ])
  })

  it('records a remark on the live Session without command bookkeeping', async () => {
    const test = await harness()
    await expect(test.ctx.sessionFeedback.record({
      sessionId: test.session.id, text: '  the diff view is unreadable ', category: 'product-interaction',
    })).resolves.toEqual({ ok: true, value: { recorded: true, submitted: null, analysis: null } })
    await expect(test.ctx.sessionFeedback.record({ sessionId: test.session.id }))
      .resolves.toEqual({ ok: true, value: { recorded: true, submitted: null, analysis: null } })
    expect(test.session.snapshotEvents().map(event => event.type)).toEqual(['feedback/record', 'feedback/record'])
    expect(feedbackRecords(test.session)).toEqual([
      { text: 'the diff view is unreadable', category: 'product-interaction' },
      {},
    ])
    expect(getOrCreateAnonymousUserId).not.toHaveBeenCalled()
  })

  it('reports session-not-found for a Session no live owner carries', async () => {
    const test = await harness()
    const missing = brandString<SessionId>('no-such-session')
    await expect(test.ctx.sessionFeedback.record({ sessionId: missing, text: 'lost' }))
      .resolves.toEqual({ ok: false, error: { code: 'session-not-found', sessionId: missing } })
    expect(test.session.snapshotEvents()).toEqual([])
  })

  it('is mounted and unmounted with the plugin', async () => {
    const test = await harness()
    expect(test.ctx.get('sessionFeedback')).toBeDefined()
    await test.plugin.dispose()
    expect(test.ctx.get('sessionFeedback')).toBeUndefined()
  })
})

describe('/feedback human command', () => {
  it('acknowledges feedback and records its payload exactly once in the domain event', async () => {
    const test = await harness()
    await expect(run(test, ' the diff view is unreadable')).resolves.toEqual({
      kind: 'success',
      text: `Feedback recorded for session ${test.session.id}\nAnonymous user: ${USER_ID}.`,
    })
    expect(feedbackTexts(test.session)).toEqual(['the diff view is unreadable'])
    const commandRun = test.session.snapshotEvents().find(event => event.type === 'command/run')
    expect(commandRun?.type === 'command/run' && Object.hasOwn(commandRun.data, 'args')).toBe(false)
    expect(JSON.stringify(test.session.snapshotEvents()).match(/the diff view is unreadable/gu)).toHaveLength(1)
  })

  it('exports a command-independent feedback producer', async () => {
    const test = await harness()
    commandFeedback.recordFeedback(test.session, { text: '  recorded outside a command  ' })
    commandFeedback.recordFeedback(test.session, { text: ' \n\t ', category: 'service-stability' })
    commandFeedback.recordFeedback(test.session, {})
    expect(test.session.snapshotEvents().map(event => event.type))
      .toEqual(['feedback/record', 'feedback/record', 'feedback/record'])
    // Blank text is recorded as absent; an entry with neither member still records.
    expect(feedbackRecords(test.session)).toEqual([
      { text: 'recorded outside a command' },
      { category: 'service-stability' },
      {},
    ])
  })

  it('publishes the fixed category taxonomy in presentation order', () => {
    expect(commandFeedback.FEEDBACK_CATEGORIES).toEqual([
      'task-result', 'instruction-following', 'product-interaction', 'service-stability',
      'resource-cost', 'security-privacy-permission', 'other',
    ])
  })

  it('keeps command bookkeeping around the authoritative feedback event', async () => {
    const test = await harness()
    await run(test, ' nothing else happens')
    expect(test.session.snapshotEvents().map(event => event.type)).toEqual([
      'command/run', 'feedback/record', 'command/done',
    ])
  })

  it('normalizes surrounding whitespace without parsing command-like content', async () => {
    const test = await harness()
    await run(test, ' /plan felt SLOW\n\ttwice today ')
    expect(feedbackTexts(test.session)).toEqual(['/plan felt SLOW\n\ttwice today'])
  })

  it('records each entry separately without replacing earlier ones', async () => {
    const test = await harness()
    await run(test, ' first')
    await run(test, ' second')
    expect(feedbackTexts(test.session)).toEqual(['first', 'second'])
  })

  it('records concurrent submissions in dispatch order', async () => {
    const test = await harness()
    const signal = new AbortController().signal
    // Command adapters may dispatch concurrent requests without awaiting one another.
    const settled = await Promise.all([
      test.ctx.commands.execute(test.agent, '/feedback first', [], signal),
      test.ctx.commands.execute(test.agent, '/feedback second', [], signal),
    ])
    expect(settled.map(item => item?.result)).toEqual([
      { kind: 'success', text: `Feedback recorded for session ${test.session.id}\nAnonymous user: ${USER_ID}.` },
      { kind: 'success', text: `Feedback recorded for session ${test.session.id}\nAnonymous user: ${USER_ID}.` },
    ])
    expect(feedbackTexts(test.session)).toEqual(['first', 'second'])
  })

  it('keeps every recorded event out of model context and derived history', async () => {
    const test = await harness()
    await run(test, ' invisible to the model')
    for (const event of test.session.snapshotEvents()) {
      expect('surfaceOp' in event).toBe(false)
      expect(test.session.deriveEventMessage(event)).toBeNull()
    }
    expect(foldSurface(test.session.snapshotEvents()).nodes).toEqual([])
    expect(test.session.surface.nodes).toEqual([])
    expect(test.session.deriveMessages()).toEqual([])
  })

  it('rejects empty and whitespace-only input as a failed command record', async () => {
    const test = await harness()
    const expected = {
      kind: 'error',
      text: 'Feedback text is required. Usage: /feedback <text>',
    }
    await expect(run(test)).resolves.toEqual(expected)
    await expect(run(test, '   \n\t ')).resolves.toEqual(expected)
    expect(getOrCreateAnonymousUserId).not.toHaveBeenCalled()
    expect(feedbackTexts(test.session)).toEqual([])
    const done = test.session.snapshotEvents().filter(event => event.type === 'command/done')
    expect(done.map(event => event.data.kind)).toEqual(['error', 'error'])
    for (const event of test.session.snapshotEvents()) {
      if (event.type === 'command/run') expect(Object.hasOwn(event.data, 'args')).toBe(false)
    }
  })

  it('records nothing when dispatch rejects an already-cancelled request', async () => {
    const test = await harness()
    const controller = new AbortController()
    controller.abort(new Error('user cancelled the command'))
    await expect(test.ctx.commands.execute(test.agent, '/feedback too late', [], controller.signal))
      .rejects.toThrow('user cancelled the command')
    expect(test.session.snapshotEvents()).toEqual([])
  })
})

describe('sessionFeedback pipeline orchestration', () => {
  interface Calls { collect: number; triage: number; submit: number; flags: unknown; payload: unknown; triageMessage: string | null }

  function fakeServices(options: { triage?: 'ok' | 'null' | 'throw'; submit?: 'ok' | 'null' | 'throw'; enabled?: boolean } = {}): { calls: Calls; services: unknown[] } {
    const calls: Calls = { collect: 0, triage: 0, submit: 0, flags: null, payload: null, triageMessage: null }
    const collect = { name: 'fake-collect', apply: (ctx: Context) => { ctx.provide('feedbackCollect', {
      collect: async (input: { share: unknown }) => {
        calls.collect += 1
        calls.flags = input.share
        return { system: { platform: 'darwin' } }
      },
    }) } }
    const triage = { name: 'fake-triage', apply: (ctx: Context) => { ctx.provide('feedbackTriage', {
      triage: async (input: { message: string }) => {
        calls.triage += 1
        calls.triageMessage = input.message
        if (options.triage === 'throw') throw new Error('triage down')
        if (options.triage === 'null') return null
        return { category: 'product-interaction', severity: 'medium', summary: 'dialog friction' }
      },
    }) } }
    const submit = { name: 'fake-submit', apply: (ctx: Context) => { ctx.provide('feedbackSubmit', {
      enabled: () => options.enabled ?? true,
      submit: async (payload: unknown) => {
        calls.submit += 1
        calls.payload = payload
        if (options.submit === 'throw') throw new Error('endpoint down')
        if (options.submit === 'null') return null
        return { id: 'fb-1' }
      },
    }) } }
    return { calls, services: [collect, triage, submit] }
  }

  async function piped(options: { triage?: 'ok' | 'null' | 'throw'; submit?: 'ok' | 'null' | 'throw'; enabled?: boolean } = {}): Promise<{ test: Harness; calls: Calls }> {
    const test = await harness()
    const { calls, services } = fakeServices(options)
    for (const service of services) await test.ctx.plugin(service as never, {} as never)
    return { test, calls }
  }

  it('runs collect -> triage -> submit and returns both results', async () => {
    const { test, calls } = await piped()
    const result = await test.ctx.sessionFeedback.record({ sessionId: test.session.id, text: 'broken' })
    expect(result).toEqual({ ok: true, value: { recorded: true, submitted: { id: 'fb-1' }, analysis: { category: 'product-interaction', severity: 'medium', summary: 'dialog friction' } } })
    expect(calls.collect).toBe(1)
    expect(calls.triage).toBe(1)
    expect(calls.submit).toBe(1)
    expect(calls.flags).toEqual({ systemInfo: true, context: true, session: true, message: true })
    expect(JSON.parse(JSON.stringify(calls.payload))).toMatchObject({ message: 'broken', analysis: { severity: 'medium' } })
  })

  it('degrades to nulls when triage or submit fail, and the record always succeeds', async () => {
    const triageDown = await piped({ triage: 'throw', submit: 'ok' })
    expect((await triageDown.test.ctx.sessionFeedback.record({ sessionId: triageDown.test.session.id, text: 'x' }))).toMatchObject({ ok: true, value: { recorded: true, submitted: { id: 'fb-1' }, analysis: null } })
    const submitDown = await piped({ submit: 'null' })
    expect((await submitDown.test.ctx.sessionFeedback.record({ sessionId: submitDown.test.session.id, text: 'x' }))).toMatchObject({ ok: true, value: { submitted: null, analysis: { severity: 'medium' } } })
    const disabled = await piped({ enabled: false })
    const disabledResult = await disabled.test.ctx.sessionFeedback.record({ sessionId: disabled.test.session.id, text: 'x' })
    expect(disabledResult).toMatchObject({ ok: true, value: { submitted: null } })
    expect(disabled.calls.submit).toBe(0)
  })

  it('omits the endpoint message when the message flag is off and keeps it on otherwise', async () => {
    const off = await piped()
    await off.test.ctx.sessionFeedback.record({
      sessionId: off.test.session.id,
      text: 'the secret remark',
      share: { message: false },
    })
    expect(off.calls.submit).toBe(1)
    expect(JSON.parse(JSON.stringify(off.calls.payload))).not.toHaveProperty('message')
    // The local record still keeps the text: the record is the user's own log.
    expect(feedbackRecords(off.test.session).some(record => record.text === 'the secret remark')).toBe(true)

    const on = await piped()
    await on.test.ctx.sessionFeedback.record({ sessionId: on.test.session.id, text: 'the shared remark' })
    expect(JSON.parse(JSON.stringify(on.calls.payload))).toMatchObject({ message: 'the shared remark' })
  })

  it('redacts secrets and home paths from the shared remark before triage and submit', async () => {
    const { test, calls } = await piped()
    const raw = `token sk-abcdefghijklmnopqrstuvwxyz mail bob@example.com at ${homedir()}/notes.txt`
    await test.ctx.sessionFeedback.record({ sessionId: test.session.id, text: raw })
    const expected = 'token <redacted> mail <email> at ~/notes.txt'
    expect(calls.triageMessage).toBe(expected)
    expect(JSON.parse(JSON.stringify(calls.payload))).toMatchObject({ message: expected })
    // The local record is the human's own log and keeps the raw text.
    expect(feedbackRecords(test.session).some(record => record.text === raw)).toBe(true)
  })

  it('honors share:false and submit:false from the request', async () => {
    const { test, calls } = await piped()
    await test.ctx.sessionFeedback.record({
      sessionId: test.session.id,
      text: 'private',
      share: { context: false },
      submit: false,
    })
    expect(calls.flags).toEqual({ systemInfo: true, context: false, session: true, message: true })
    expect(calls.submit).toBe(0)
  })
})
