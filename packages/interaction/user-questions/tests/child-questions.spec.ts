import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import UserQuestionService, {
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'

interface InboxRecorder {
  readonly calls: { method: 'send' | 'steer' | 'followup'; message: UserMessage; target?: string; wakeup?: boolean }[]
}

type StubAgent = Agent & InboxRecorder

function stubAgent(
  id: string,
  options: {
    delegationDepth?: number
    origin?: 'subagent'
    parentSession?: string
    status?: 'idle' | 'running'
    label?: string
    seed?: readonly Record<string, unknown>[]
  } = {},
): StubAgent {
  const agentId = brandString<SessionId>(id)
  const events = [
    ...(options.label === undefined ? [] : [{
      type: 'subagent/descriptor',
      seq: 0,
      time: 1,
      data: { version: 3, mode: 'continuable', provider: 'spawn', label: options.label },
    }]),
    ...(options.seed ?? []),
  ].map((event, index) => ({ ...event, seq: index, time: index + 1 }))
  const session = Session.create(agentId, events as never, {
    version: SESSION_FORMAT_VERSION,
    id: agentId,
    createdAt: 0,
    isSeeded: false,
    delegationDepth: options.delegationDepth ?? 0,
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.parentSession === undefined ? {} : { parentSession: brandString<SessionId>(options.parentSession) }),
  })
  const inbox = {
    nextTurn: [] as UserMessage[],
    nextStep: [] as UserMessage[],
    clear() { this.nextTurn.length = 0; this.nextStep.length = 0 },
    append() {},
    prepend() {},
    replace: () => false,
    remove: (messageId: MessageId) => {
      for (const list of [inbox.nextTurn, inbox.nextStep]) {
        const index = list.findIndex(message => message.id === messageId)
        if (index >= 0) { list.splice(index, 1); return true }
      }
      return false
    },
    splice: () => [],
  }
  const calls: InboxRecorder['calls'] = []
  const agent = {
    id: agentId,
    options: {},
    session,
    model: {},
    inbox,
    status: options.status ?? 'idle',
    ctx: new Context(),
    calls,
    send(message: UserMessage, target: string, wakeup: boolean) {
      calls.push({ method: 'send', message, target, wakeup })
      if (target === 'next-step') inbox.nextStep.push(message)
      else inbox.nextTurn.push(message)
    },
    followup(message: UserMessage) {
      calls.push({ method: 'followup', message })
      inbox.nextTurn.push(message)
    },
    steer(message: UserMessage) {
      calls.push({ method: 'steer', message })
      inbox.nextStep.push(message)
    },
    inject() {},
    cancel() {},
    runMaintenance: (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as unknown as StubAgent
  return agent
}

function registerAnswerer(
  ctx: Context,
  answerer: (request: AskUserQuestionRequest) => Promise<AskUserQuestionAnswer>,
): AskUserQuestionRequest[] {
  const seen: AskUserQuestionRequest[] = []
  ctx.on('user-questions/request', (request) => {
    seen.push(request)
    return answerer(request)
  })
  return seen
}

async function setup(config?: ConstructorParameters<typeof UserQuestionService>[1]) {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService, config)
  return ctx
}

const question = { id: 'confirm', question: 'Proceed with the patch?', options: [{ label: 'yes' }, { label: 'no' }] }

function enterParentAndChild(
  ctx: Context,
  options: { parentStatus?: 'idle' | 'running'; parentSeed?: readonly Record<string, unknown>[]; childLabel?: string } = {},
) {
  const parent = stubAgent('root', {
    ...(options.parentStatus === undefined ? {} : { status: options.parentStatus }),
    ...(options.parentSeed === undefined ? {} : { seed: options.parentSeed }),
  })
  const child = stubAgent('child-session', { delegationDepth: 1, origin: 'subagent', parentSession: 'root', label: options.childLabel ?? 'Fixer: fix the tests' })
  ctx.agents.enter(parent)
  ctx.agents.enter(child)
  return { parent, child }
}

describe('UserQuestionService child-question routing', () => {
  it('delivers a child question to an idle parent as a notice and resolves the child when answered', async () => {
    const ctx = await setup()
    const answerer = registerAnswerer(ctx, async request => ({ answers: request.questions.map(item => ({ id: item.id, selected: [] })) }))
    const { parent, child } = enterParentAndChild(ctx)

    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await vi.waitFor(() => { expect(parent.calls).toHaveLength(1) })
    expect(parent.calls[0]?.method).toBe('followup')
    const notice = parent.calls[0]?.message as UserMessage
    expect(notice.source).toMatchObject({
      kind: 'subagent-question',
      form: 'notice',
      childSessionId: child.id,
      childRole: 'Fixer',
      childTitle: 'fix the tests',
      questionIds: ['confirm'],
    })
    const text = notice.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('Question from Fixer (fix the tests): Proceed with the patch?')
    expect(text).toContain('- yes')
    expect(answerer).toHaveLength(0)

    const receipt = ctx.userQuestions.answerChild(parent, child.id, 'yes')
    await expect(pending).resolves.toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
    expect(receipt).toMatchObject({ childId: child.id, role: 'Fixer' })
  })

  it('accepts the child role label as childId and answers by custom text when no option matches', async () => {
    const ctx = await setup()
    const { parent, child } = enterParentAndChild(ctx)
    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await vi.waitFor(() => { expect(parent.calls).toHaveLength(1) })
    ctx.userQuestions.answerChild(parent, 'Fixer', 'Only if tests pass')
    await expect(pending).resolves.toEqual({
      answers: [{ id: 'confirm', selected: [], custom: 'Only if tests pass' }],
    })
  })

  it('steers a mid-turn parent at its next step instead of opening a turn', async () => {
    const ctx = await setup()
    const { parent, child } = enterParentAndChild(ctx, { parentStatus: 'running' })
    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await vi.waitFor(() => { expect(parent.calls).toHaveLength(1) })
    expect(parent.calls[0]?.method).toBe('steer')
    ctx.userQuestions.answerChild(parent, child.id, 'yes')
    await expect(pending).resolves.toMatchObject({ answers: [{ id: 'confirm', selected: ['yes'] }] })
  })

  it('escalates to the normal user card with the parent framing and gives the user answer to the child', async () => {
    const ctx = await setup()
    const seen = registerAnswerer(ctx, async request => ({
      answers: request.questions.map(item => ({ id: item.id, selected: [], custom: 'from user' })),
    }))
    const { parent, child } = enterParentAndChild(ctx)
    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await vi.waitFor(() => { expect(parent.calls).toHaveLength(1) })

    const receipt = await ctx.userQuestions.escalateChildToUser(parent, child.id, 'The operator must pick.')
    expect(receipt).toMatchObject({ childId: child.id, role: 'Fixer' })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.agent?.id).toBe(parent.id)
    expect(seen[0]?.origin).toEqual({ childSessionId: child.id })
    expect(seen[0]?.questions[0]?.question).toBe('The operator must pick.\nProceed with the patch?')
    await expect(pending).resolves.toEqual({
      answers: [{ id: 'confirm', selected: [], custom: 'from user' }],
    })
    expect(() => ctx.userQuestions.answerChild(parent, child.id, 'late')).toThrow(UserQuestionError)
  })

  it('falls back to the user when the parent does not answer or escalate before the timeout', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    const ctx = await setup()
    const seen = registerAnswerer(ctx, async request => ({
      answers: request.questions.map(item => ({ id: item.id, selected: ['yes'] })),
    }))
    const { parent, child } = enterParentAndChild(ctx)
    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await Promise.resolve()
    expect(parent.calls).toHaveLength(1)
    expect(seen).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(120_000)
    await expect(pending).resolves.toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.agent?.id).toBe(parent.id)
    expect(seen[0]?.origin).toEqual({ childSessionId: child.id })
  })

  it('asks the user straight away when the parent last turn was a user abort', async () => {
    const ctx = await setup()
    const seen = registerAnswerer(ctx, async request => ({
      answers: request.questions.map(item => ({ id: item.id, selected: ['yes'] })),
    }))
    const { parent, child } = enterParentAndChild(ctx, {
      parentSeed: [{ type: 'turn/end', seq: 0, time: 0, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }],
    })

    await expect(ctx.userQuestions.ask({ questions: [question], agent: child }))
      .resolves.toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
    expect(parent.calls).toHaveLength(0)
    expect(seen).toHaveLength(1)
  })

  it('preserves the old direct denial when routeToParent is false', async () => {
    const ctx = await setup({ subagentQuestions: { routeToParent: false } })
    const answerer = registerAnswerer(ctx, async () => ({ answers: [] }))
    const { parent, child } = enterParentAndChild(ctx)

    await expect(ctx.userQuestions.ask({ questions: [question], agent: child }))
      .rejects.toMatchObject({ name: 'UserQuestionError', code: 'DELEGATED_CALLER' })
    expect(parent.calls).toHaveLength(0)
    expect(answerer).toHaveLength(0)
  })

  it('keeps approval asks off the parent route', async () => {
    const ctx = await setup()
    const { parent, child } = enterParentAndChild(ctx)
    await expect(ctx.userQuestions.ask({
      questions: [{
        id: 'perm', question: 'Allow?', detail: 'run bash', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
        options: [{ label: 'Allow' }, { label: 'Deny' }],
      }],
      agent: child,
    })).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
    expect(parent.calls).toHaveLength(0)
  })

  it('keeps plan-review asks off the parent route', async () => {
    const ctx = await setup()
    const { parent, child } = enterParentAndChild(ctx)
    await expect(ctx.userQuestions.ask({
      questions: [{
        id: 'plan-review', question: 'Approve this plan?', detail: '# Plan',
        intent: { kind: 'plan-review', approve: 'Approve' },
        options: [{ label: 'Approve' }, { label: 'Keep planning' }],
      }],
      agent: child,
    })).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
    expect(parent.calls).toHaveLength(0)
  })

  it('does not auto-wake an idle parent when a user turn is already queued', async () => {
    const ctx = await setup()
    const { parent, child } = enterParentAndChild(ctx)
    ;(parent.inbox.nextTurn as UserMessage[]).push(createUserMessage({ content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } }))
    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await vi.waitFor(() => { expect(parent.calls).toHaveLength(1) })
    expect(parent.calls[0]).toMatchObject({ method: 'send', target: 'next-turn', wakeup: false })
    ctx.userQuestions.answerChild(parent, child.id, 'yes')
    await pending
  })

  it('does not auto-wake an idle parent when the goal round budget is exhausted', async () => {
    const ctx = await setup()
    ;(ctx as unknown as { provide(key: string, value: unknown): void }).provide('goals', {
      get: () => ({ roundsStarted: 3, goal: { maxGoalRounds: 3 } }),
    })
    const { parent, child } = enterParentAndChild(ctx)
    const pending = ctx.userQuestions.ask({ questions: [question], agent: child })
    await vi.waitFor(() => { expect(parent.calls).toHaveLength(1) })
    expect(parent.calls[0]).toMatchObject({ method: 'send', target: 'next-turn', wakeup: false })
    ctx.userQuestions.answerChild(parent, child.id, 'yes')
    await pending
  })

  it('uses a mounted userQuestionForwarder when the parent is unavailable', async () => {
    const ctx = await setup()
    const forwarded: unknown[] = []
    ;(ctx as unknown as { provide(key: string, value: unknown): void }).provide('userQuestionForwarder', {
      ask: async (request: { questions: unknown[]; origin?: unknown }) => {
        forwarded.push(request.origin)
        return { answers: [{ id: 'confirm', selected: ['yes'] }] }
      },
    })
    const child = stubAgent('orphan-child', { delegationDepth: 1, origin: 'subagent', parentSession: 'missing-parent' })
    ctx.agents.enter(child)

    await expect(ctx.userQuestions.ask({ questions: [question], agent: child }))
      .resolves.toEqual({ answers: [{ id: 'confirm', selected: ['yes'] }] })
    expect(forwarded).toEqual([{ childSessionId: child.id }])
  })
})
