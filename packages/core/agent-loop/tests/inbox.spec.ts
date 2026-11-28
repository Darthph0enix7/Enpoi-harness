import { unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, onTestFinished } from 'vitest'
import { inboxProjectionDefinition, ReactLoopInbox } from '../src/inbox.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

function unsupportedInbox(): Agent['inbox'] {
  const rejectMutation = (): never => {
    throw new Error('this test Agent does not support Inbox mutations')
  }
  return {
    nextTurn: [], nextStep: [], clear: rejectMutation, append: rejectMutation,
    prepend: rejectMutation, replace: rejectMutation, remove: rejectMutation, splice: rejectMutation,
  }
}

function stubAgent(rawId: string, overrides: Partial<Agent> = {}): Agent {
  const id = brandString<SessionId>(rawId)
  const session = overrides.session ?? Session.create(id)
  const ctx = overrides.ctx ?? new Context()
  return {
    id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
    ...overrides,
  }
}

async function inboxAgent(rawId: string): Promise<{
  ctx: Context
  session: Session
  agent: Agent
  inbox: ReactLoopInbox
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
  const session = ctx.sessions.create(brandString<SessionId>(rawId))
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(() => projection.stateOf(session), session, agentEvents(ctx, agent))
  Object.assign(agent, { inbox })
  return { ctx, session, agent, inbox }
}

async function reconstructPersistedInbox(
  rawId: string,
  populate: (session: Session) => void,
): Promise<Error> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(brandString<SessionId>(rawId))
  populate(session)
  await ctx.plugin(SessionProjectionRegistry)
  const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(() => projection.stateOf(session), session, agentEvents(ctx, agent))
  try {
    void inbox.nextTurn
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('persisted inbox reconstruction unexpectedly succeeded')
}

describe('ReactLoopInbox', () => {
  it('retains inbox reads after the shared registration is released', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = ctx.sessions.create(brandString<SessionId>('inbox-projection'))
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }],
      source: { kind: 'user' },
    })
    session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [pending],
    })
    const agent = stubAgent('inbox-projection', { ctx, session })
    const dispatch = agentEvents(ctx, agent)
    const first = new ReactLoopInbox(() => projection.stateOf(session), session, dispatch)
    const second = new ReactLoopInbox(() => projection.stateOf(session), session, dispatch)

    expect(first.nextTurn).toEqual([pending])
    expect(second.nextTurn).toEqual([pending])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [pending],
      'next-step': [],
    })
    const row = ctx.sessionProjections.checkpoint(session).inbox

    await projection.dispose()
    expect(ctx.sessionProjections.checkpoint(session)).toHaveProperty('inbox', row)
    expect(ctx.sessionProjections.checkpoint(ctx.sessions.create())).not.toHaveProperty('inbox')
    expect(first.nextTurn).toEqual([pending])
    first.clear()
    expect(second.nextTurn).toEqual([])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toBeUndefined()
  })

  it('rejects invalid durable coordinates and duplicate identities during reconstruction', async () => {
    const outOfRange = await reconstructPersistedInbox('invalid-inbox-range', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      })
    })
    expect(outOfRange.message).toBe('invalid persisted inbox splice at session seq 0')
    expect((outOfRange.cause as Error).message).toBe('invalid inbox splice')

    const pending = createUserMessage({
      content: [{ type: 'text', text: 'duplicate' }],
      source: { kind: 'user' },
    })
    const duplicate = await reconstructPersistedInbox('invalid-inbox-duplicate', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, inserted: [pending],
      })
      session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, inserted: [pending],
      })
    })
    expect(duplicate.message).toBe('invalid persisted inbox splice at session seq 1')
    expect((duplicate.cause as Error).message).toBe(`message "${pending.id}" is already pending`)
  })

  it('projects inherited inbox events in a forked session', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const projection = await ctx.sessionProjections.register(inboxProjectionDefinition)
    const parent = ctx.sessions.create(brandString<SessionId>('inbox-fork-parent'))
    const parentAgent = stubAgent('inbox-fork-parent', { ctx, session: parent })
    const parentInbox = new ReactLoopInbox(() => projection.stateOf(parent), parent, agentEvents(ctx, parentAgent))
    const inherited = createUserMessage({
      content: [{ type: 'text', text: 'parent pending' }],
      source: { kind: 'user' },
    })
    parentInbox.append('next-turn', inherited)
    const child = ctx.sessions.fork(parent, undefined, brandString<SessionId>('inbox-fork-child'))
    const childAgent = stubAgent('inbox-fork-child', { ctx, session: child })
    const childInbox = new ReactLoopInbox(() => projection.stateOf(child), child, agentEvents(ctx, childAgent))

    expect(child.inheritedEventCount).toBe(parent.snapshotEvents().length)
    expect(childInbox.nextTurn).toEqual([inherited])

    const own = createUserMessage({
      content: [{ type: 'text', text: 'child pending' }],
      source: { kind: 'user' },
    })
    childInbox.append('next-turn', own)
    expect(childInbox.nextTurn).toEqual([inherited, own])

  })

  it('updates the projection cell before session observers run', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-live-projection')
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'direct' }],
      source: { kind: 'user' },
    })
    let observed: readonly UserMessage[] | undefined
    ctx.on('session/event', (subject, event) => {
      if (subject === session && event.type === 'agent/inbox/spliced') {
        observed = inbox.nextTurn
      }
    })

    inbox.append('next-turn', pending)

    expect(observed).toEqual([pending])
    expect(ctx.sessionProjections.snapshot(session).values.inbox).toEqual({
      'next-turn': [pending], 'next-step': [],
    })
  })

  it('replaces a pending message by identity across both lists', async () => {
    const { ctx, agent } = await inboxAgent('replace-inbox')
    const inserted: UserMessage[] = []
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => void inserted.push(message))
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const original = createUserMessage({
      content: [{ type: 'text', text: 'original' }],
      source: { kind: 'user' },
    })
    const nextStep = createUserMessage({
      content: [{ type: 'text', text: 'step' }],
      source: { kind: 'user' },
    })
    const replacement = createUserMessage({
      content: [{ type: 'text', text: 'replacement' }],
      source: { kind: 'user' },
    })
    const editedStep = freezeMessage({
      ...nextStep,
      content: [{ type: 'text', text: 'edited step' }],
    })
    agent.inbox.append('next-turn', original)
    agent.inbox.append('next-step', nextStep)

    expect(agent.inbox.replace(createUserMessage({
      content: [{ type: 'text', text: 'missing' }],
      source: { kind: 'user' },
    }).id, replacement)).toBe(false)
    expect(agent.inbox.replace(original.id, replacement)).toBe(true)
    expect(agent.inbox.replace(nextStep.id, editedStep)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([replacement])
    expect(agent.inbox.nextStep).toEqual([editedStep])
    expect(discarded).toEqual([original, nextStep])
    expect(inserted).toEqual([original, nextStep, replacement, editedStep])
    expect(() => { agent.inbox.replace(editedStep.id, replacement) })
      .toThrow(`message "${replacement.id}" is already pending`)
  })

  it('normalizes splice coordinates, rejects duplicate identities, and reports missing removals', async () => {
    const { agent } = await inboxAgent('splice-inbox')
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    })
    const prefixed = createUserMessage({
      content: [{ type: 'text', text: 'prefixed' }],
      source: { kind: 'user' },
    })

    agent.inbox.splice('next-turn', Number.NaN, Number.NaN, [first, second])
    expect(agent.inbox.nextTurn).toEqual([first, second])
    expect(agent.inbox.splice('next-turn', -1, 1, [])).toEqual([second])
    agent.inbox.prepend('next-turn', prefixed)
    expect(agent.inbox.nextTurn).toEqual([prefixed, first])
    expect(agent.inbox.remove(second.id)).toBe(false)
    expect(() => { agent.inbox.append('next-step', first) }).toThrow(`message "${first.id}" is already pending`)
  })

  it('delivers concurrently enqueued prompts in arrival order (FIFO)', async () => {
    const { session, inbox } = await inboxAgent('fifo-inbox')
    const prompts = Array.from({ length: 12 }, (_, index) => createUserMessage({
      content: [{ type: 'text', text: `prompt-${String(index)}` }],
      source: { kind: 'user' },
    }))
    // Interleave the enqueue through microtasks: arrival order is the only
    // ordering signal available to the inbox.
    await Promise.all(prompts.map(async (prompt) => {
      await Promise.resolve()
      inbox.append('next-turn', prompt)
    }))

    expect(inbox.nextTurn.map(message => message.id)).toEqual(prompts.map(message => message.id))
    // Each insert lands BEHIND the pending queue: `start: 0` appears only
    // while the list is empty (the first prompt), and the index of every later
    // insert is the current length. `claim` removes index 0, so the oldest
    // queued prompt is delivered first.
    const inserts = session.snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced' ? [event.data] : [])
    expect(inserts.map(data => data.start)).toEqual(prompts.map((_, index) => index))
    for (const [index, prompt] of prompts.entries()) {
      expect(inbox.claim('next-turn', index + 1).map(message => message.id)).toEqual([prompt.id])
    }
    expect(inbox.nextTurn).toEqual([])
  })

  it('clears both pending lists as durable cancellations', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-inbox')
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([])
    expect(discarded).toEqual([nextStep, nextTurn])
    expect(session.snapshotEvents().slice(beforeClear).map(event => event.type === 'agent/inbox/spliced'
      ? event.data
      : event.type)).toEqual([
      { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    ])

    agent.inbox.clear()
    expect(session.snapshotEvents()).toHaveLength(beforeClear + 2)
  })

  it('withdraws a pending goal continuation round and keeps its observations', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-goal-round')
    const discarded: UserMessage[] = []
    // The goal-round producer's own source kind, as the merge-extensible map
    // accepts it. An autonomous round asks for a turn; a stop refuses it.
    const round = createUserMessage({
      content: [{ type: 'text', text: '<goal_round>' }],
      source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 1 } as never,
    })
    const notice = createUserMessage({
      content: [{ type: 'text', text: 'Background subagent child-1 finished.' }],
      source: { kind: 'subagent-settled', form: 'notice', summary: 'finished', senderSessionId: SessionId('child-1') } as never,
    })
    agent.inbox.append('next-turn', round)
    agent.inbox.append('next-step', notice)
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([notice])
    expect(discarded).toEqual([round])
    expect(session.snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced' ? [event.data] : [])
      .filter(data => data.outcome === 'canceled')
      .map(data => ({ target: data.target, removedCount: data.removedCount })))
      .toEqual([{ target: 'next-turn', removedCount: 1 }])
  })

  it('preserves system-generated observations and discards only operator input', async () => {
    const { ctx, session, agent } = await inboxAgent('clear-preserve')
    const discarded: UserMessage[] = []
    const inserted: UserMessage[] = []
    const userTurn = createUserMessage({ content: [{ type: 'text', text: 'queued turn' }], source: { kind: 'user' } })
    const userStep = createUserMessage({ content: [{ type: 'text', text: 'steer' }], source: { kind: 'user' } })
    // Any producer kind other than `user` stands for the system-generated
    // observations (settlement notices, relays) that outlive a stop; the real
    // `subagent-settled` message is covered by the subagent integration spec.
    const notice = createUserMessage({
      content: [{ type: 'text', text: 'Background subagent child-1 finished.' }],
      source: { kind: 'system-prompt' },
    })
    agent.inbox.append('next-turn', userTurn)
    agent.inbox.append('next-step', userStep)
    agent.inbox.append('next-step', notice)
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    ctx.on('agent/inbox/inserted', ({ message }) => void inserted.push(message))

    agent.inbox.clear()

    expect(agent.inbox.nextTurn).toEqual([])
    expect(agent.inbox.nextStep).toEqual([notice])
    expect(discarded).toEqual([userStep, userTurn])
    expect(inserted).toEqual([])
    expect(session.snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced' ? [event.data] : [])
      .filter(data => data.outcome === 'canceled')
      .map(data => data.removedCount)).toEqual([1, 1])
  })

  it('is a durable no-op when only system-generated observations are pending', async () => {
    const { session, agent } = await inboxAgent('clear-notice-only')
    const notice = createUserMessage({
      content: [{ type: 'text', text: 'Background subagent child-1 finished.' }],
      source: { kind: 'system-prompt' },
    })
    agent.inbox.append('next-step', notice)
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(agent.inbox.nextStep).toEqual([notice])
    expect(session.snapshotEvents()).toHaveLength(beforeClear)
  })
})
