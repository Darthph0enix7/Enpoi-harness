import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type LlmFailure } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { apply, childParkNoticeText, clockHHMM, type Config, type QuotaParkService } from '../src/quota-park.ts'

const NOW = Date.parse('2026-12-01T10:00:00Z')

interface FakeAgent extends Agent {
  readonly events: SessionEvent[]
  readonly messages: unknown[]
  readonly followups: unknown[]
  abort(): void
}

function fakeSession(id: string, header: Record<string, unknown> = {}): Session & { events: SessionEvent[] } {
  const events: SessionEvent[] = []
  const session = {
    id,
    header: { version: 5, id, createdAt: NOW, isSeeded: false, ...header },
    events,
    append(type: string, data: unknown) {
      const event = { type, seq: events.length, time: Date.now(), data } as unknown as SessionEvent
      events.push(event)
      return event
    },
    snapshotEvents: () => [...events],
    requestHeader: () => undefined,
    get seq() { return events.length },
  }
  return session as unknown as Session & { events: SessionEvent[] }
}

function fakeAgent(id: string, session: Session, controller: AbortController): FakeAgent {
  const messages: unknown[] = []
  const followups: unknown[] = []
  return {
    id,
    session,
    events: (session as unknown as { events: SessionEvent[] }).events,
    messages,
    followups,
    abort: () => { controller.abort(new Error('user cancel')) },
    cancel: (cause: unknown) => { controller.abort(cause) },
    status: 'idle',
    steer: (message: unknown) => { messages.push(message) },
    inject: (message: unknown) => { messages.push(message) },
    followup: (message: unknown) => { messages.push(message); followups.push(message) },
    whenIdle: async () => undefined,
  } as unknown as FakeAgent
}

interface Harness {
  ctx: Context
  service: QuotaParkService
  agents: Map<string, Agent>
  emitted: { event: string; payload: unknown }[]
  requestError: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>
  persistence?: {
    list(): Promise<readonly { header: { id: string } }[]>
    open(id: string, access: 'read'): Promise<{
      read(): Promise<{ events: readonly SessionEvent[] }>
      close(): Promise<void>
    }>
  }
  resumeCalls: { resumeSessionId: string }[]
  cleanup: () => void
}

function harness(options: { parkMaxHours?: number; persistence?: Harness['persistence']; resumeAgent?: (id: string) => Agent } = {}): Harness {
  const agents = new Map<string, Agent>()
  const emitted: { event: string; payload: unknown }[] = []
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const cleanups: (() => void)[] = []
  const resumeCalls: Harness['resumeCalls'] = []
  const services = new Map<string, unknown>()
  const ctx = {
    agents: {
      get: (id: string) => agents.get(id),
      resume: async (request: { resumeSessionId: string }) => {
        resumeCalls.push(request)
        const controller = new AbortController()
        const session = fakeSession(request.resumeSessionId)
        const agent = options.resumeAgent?.(request.resumeSessionId)
          ?? fakeAgent(request.resumeSessionId, session, controller)
        agents.set(request.resumeSessionId, agent)
        return { agent, dispose: async () => undefined }
      },
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => { listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener)) }
    },
    emit: (event: string, payload: unknown) => {
      emitted.push({ event, payload })
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    provide: (name: string, value: unknown) => { services.set(name, value); return () => {} },
    get: (name: string) => name === 'quotaPark' ? services.get(name) : name === 'sessionPersistence' ? options.persistence : undefined,
    effect: (callback: () => (() => void) | undefined) => {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => { cleanup?.() }
    },
  } as unknown as Context
  const config = {
    parkMaxHours: { get: () => options.parkMaxHours ?? 12 },
  } as unknown as Config
  apply(ctx, config, { now: () => Date.now(), random: () => 0, log: () => {}, bootScanDelayMs: 60_000_000 })
  const requestError = (payload: unknown, next: () => Promise<unknown>) => {
    const list = listeners.get('agent/request-error') ?? []
    const listener = list[0] as ((p: unknown, n: () => Promise<unknown>) => Promise<unknown>) | undefined
    if (listener === undefined) throw new Error('no request-error listener')
    return listener(payload, next)
  }
  return {
    ctx,
    service: services.get('quotaPark') as QuotaParkService,
    agents,
    emitted,
    requestError,
    ...(options.persistence === undefined ? {} : { persistence: options.persistence }),
    resumeCalls,
    cleanup: () => { for (const fn of cleanups.splice(0)) fn() },
  }
}

function failure(extra: Partial<LlmFailure> = {}): LlmFailure {
  return { message: '429 rate limited', code: 'RATE_LIMIT', provider: 'anthropic', model: 'claude-sonnet', ...extra }
}

function payload(agent: FakeAgent, controller: AbortController, fail: LlmFailure, extra: Record<string, unknown> = {}) {
  return { agent, turn: 2, step: 3, provider: 'anthropic', model: 'claude-sonnet', failure: fail, signal: controller.signal, ...extra }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('quota-park', () => {
  it('parks a root request on a known reset and resumes the same step automatically', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 60_000,
      providerRetryAfterSource: 'retry-after',
    })), next)
    await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
    expect(session.events.map(event => event.type)).toEqual(['quota/parked'])
    expect(session.events[0]?.data).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet',
      resetAt: NOW + 60_000,
      source: 'retry-after',
      turn: 2,
      step: 3,
    })
    expect(h.service.isParked('root' as never)).toBe(true)
    expect(h.emitted.map(entry => entry.event)).toEqual(['quota/parked'])

    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(next).not.toHaveBeenCalled()
    expect(session.events.map(event => event.type)).toEqual(['quota/parked', 'quota/resumed'])
    expect(session.events[1]?.data).toMatchObject({
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 60_000, outcome: 'reset', turn: 2, step: 3,
    })
    expect(h.service.isParked('root' as never)).toBe(false)
    expect(h.emitted.map(entry => entry.event)).toEqual(['quota/parked', 'quota/resumed'])
    h.cleanup()
  })

  it('records the real provider/model and window from the live single-model quota payload', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const next = vi.fn(async () => undefined)
    // Live 2.62 payload: the failure snapshot carries no provider/model; only
    // the request route on agent/request-error names the failed model.
    const liveFailure = {
      code: 'QUOTA',
      status: 429,
      message: '429: {"type":"usage_limit_reached","resets_at":1797794081,"limit_window_minutes":300,"resets_in_seconds":8003}',
      providerRetryAfterMs: 8_003_000,
      providerRetryAfterSource: 'body:resets_in_seconds',
    } as LlmFailure
    const pending = h.requestError(
      payload(agent, controller, liveFailure, { provider: 'cliproxyapi', model: 'gpt-6.3-astra' }),
      next,
    )
    await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
    expect(session.events.at(-1)?.type).toBe('quota/parked')
    expect(session.events.at(-1)?.data).toEqual({
      provider: 'cliproxyapi',
      model: 'gpt-6.3-astra',
      resetAt: NOW + 8_003_000,
      source: 'body:resets_in_seconds',
      windowMinutes: 300,
      turn: 2,
      step: 3,
    })
    expect(h.emitted.find(entry => entry.event === 'quota/parked')?.payload).toMatchObject({
      provider: 'cliproxyapi', model: 'gpt-6.3-astra', windowMinutes: 300,
    })
    await vi.advanceTimersByTimeAsync(8_003_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('uses the request route for an exhausted chain whose terminal failure carries no provider/model', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    session.append('step/start', { turn: 2, step: 3 })
    session.append('llm/attempt-failed', {
      provider: 'openai', model: 'gpt-a', code: 'RATE_LIMIT', message: 'limited', chain: 'stable', link: 1,
      next: { provider: 'cliproxyapi', model: 'gpt-6.3-astra' },
      providerRetryAfterMs: 60_000, providerRetryAfterSource: 'retry-after',
    }, { ignorable: true })
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(
      payload(agent, controller, {
        code: 'MODEL_CHAIN_EXHAUSTED',
        message: 'model chain "stable" failed',
        providerRetryAfterMs: 120_000,
        providerRetryAfterSource: 'retry-after',
      } as LlmFailure, { provider: 'cliproxyapi', model: 'gpt-6.3-astra' }),
      async () => undefined,
    )
    await Promise.resolve()
    expect(session.events.at(-1)?.type).toBe('quota/parked')
    expect(session.events.at(-1)?.data).toMatchObject({
      provider: 'openai', model: 'gpt-a', resetAt: NOW + 60_000, source: 'retry-after',
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('injects the real route into the parent notice when a subagent parks on a route-only failure', async () => {
    const h = harness()
    const controller = new AbortController()
    const childSession = fakeSession('child', { origin: 'subagent', parentSession: 'parent' })
    childSession.append('subagent/descriptor', {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'Fixer: patch the parser',
    }, { ignorable: true })
    const child = fakeAgent('child', childSession, controller)
    const parentSession = fakeSession('parent')
    const parent = fakeAgent('parent', parentSession, new AbortController())
    h.agents.set('parent', parent)
    h.agents.set('child', child)
    const pending = h.requestError(payload(child, controller, {
      code: 'QUOTA',
      status: 429,
      message: '429: {"type":"usage_limit_reached","limit_window_minutes":300,"resets_in_seconds":60}',
      providerRetryAfterMs: 60_000,
      providerRetryAfterSource: 'body:resets_in_seconds',
    } as LlmFailure, { provider: 'cliproxyapi', model: 'gpt-6.3-astra' }), async () => undefined)
    await Promise.resolve()
    const notice = parent.messages[0] as { content: { text?: string }[] }
    const text = notice.content[0]?.text ?? ''
    expect(text).toContain('cliproxyapi/gpt-6.3-astra')
    expect(text).toContain(`until ${clockHHMM(NOW + 60_000)}`)
    expect(text).not.toContain('unknown')
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('leaves the normal error path unchanged when the failure carries no reset time', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    const next = vi.fn(async () => ({ kind: 'retry' as const }))
    const result = await h.requestError(payload(agent, controller, failure({ code: 'UNKNOWN', message: 'network down' })), next)
    expect(result).toEqual({ kind: 'retry' })
    expect(next).toHaveBeenCalledTimes(1)
    expect(session.events).toEqual([])
    expect(h.emitted).toEqual([])
    h.cleanup()
  })

  it('treats a reset farther than parkMaxHours as a normal error', async () => {
    const h = harness({ parkMaxHours: 12 })
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    const next = vi.fn(async () => undefined)
    const result = await h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 13 * 3_600_000,
      providerRetryAfterSource: 'retry-after',
    })), next)
    expect(result).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    expect(session.events).toEqual([])
    h.cleanup()
  })

  it('cancels a parked wait, records the cancellation, and aborts the turn', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 30_000,
      providerRetryAfterSource: 'retry-after',
    })), next)
    await Promise.resolve()
    expect(h.service.cancel('root' as never)).toBe(true)
    await expect(pending).resolves.toBeUndefined()
    expect(next).not.toHaveBeenCalled()
    expect(session.events.map(event => event.type)).toEqual(['quota/parked', 'quota/resumed'])
    expect(session.events[1]?.data).toMatchObject({ outcome: 'cancelled' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(session.events.map(event => event.type)).toEqual(['quota/parked', 'quota/resumed'])
    h.cleanup()
  })

  it('rotates the chain first and parks until the earliest reset only when every member has a known reset', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    session.append('step/start', { turn: 2, step: 3 })
    session.append('llm/attempt-failed', {
      provider: 'openai', model: 'gpt-a', code: 'RATE_LIMIT', message: 'limited', chain: 'stable', link: 1,
      next: { provider: 'anthropic', model: 'claude-sonnet' }, providerRetryAfterMs: 60_000, providerRetryAfterSource: 'retry-after',
    }, { ignorable: true })
    const agent = fakeAgent('root', session, controller)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(agent, controller, failure({
      code: 'MODEL_CHAIN_EXHAUSTED',
      message: 'model chain "stable" failed',
      provider: 'anthropic',
      model: 'claude-sonnet',
      providerRetryAfterMs: 120_000,
      providerRetryAfterSource: 'anthropic-ratelimit-requests-reset',
    })), next)
    await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
    const parked = session.events.at(-1)
    expect(parked?.type).toBe('quota/parked')
    expect(parked?.data).toMatchObject({
      provider: 'openai',
      model: 'gpt-a',
      resetAt: NOW + 60_000,
      source: 'retry-after',
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()

    const h2 = harness()
    const controller2 = new AbortController()
    const session2 = fakeSession('root2')
    session2.append('step/start', { turn: 2, step: 3 })
    session2.append('llm/attempt-failed', {
      provider: 'openai', model: 'gpt-a', code: 'RATE_LIMIT', message: 'limited', chain: 'stable', link: 1,
      next: { provider: 'anthropic', model: 'claude-sonnet' },
    }, { ignorable: true })
    const agent2 = fakeAgent('root2', session2, controller2)
    const next2 = vi.fn(async () => undefined)
    await h2.requestError(payload(agent2, controller2, failure({
      code: 'MODEL_CHAIN_EXHAUSTED',
      message: 'model chain "stable" failed',
      provider: 'anthropic',
      model: 'claude-sonnet',
      providerRetryAfterMs: 120_000,
      providerRetryAfterSource: 'retry-after',
    })), next2)
    // One member has no known reset: the request cannot be proven blocked by
    // deterministic windows, so the ordinary failure path runs.
    expect(next2).toHaveBeenCalledTimes(1)
    expect(session2.events.some(event => event.type === 'quota/parked')).toBe(false)
    h2.cleanup()
  })

  it('injects the immediate notice into the parent when a subagent parks', async () => {
    const h = harness()
    const controller = new AbortController()
    const childSession = fakeSession('child', { origin: 'subagent', parentSession: 'parent' })
    childSession.append('subagent/descriptor', {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'Fixer: patch the parser',
    }, { ignorable: true })
    const child = fakeAgent('child', childSession, controller)
    const parentController = new AbortController()
    const parentSession = fakeSession('parent')
    const parent = fakeAgent('parent', parentSession, parentController)
    h.agents.set('parent', parent)
    h.agents.set('child', child)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(child, controller, failure({
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'retry-after',
    })), next)
    await Promise.resolve()
    expect(parent.messages).toHaveLength(1)
    const notice = parent.messages[0] as { content: { text?: string }[]; source: { kind: string } }
    expect(notice.source.kind).toBe('quota-park')
    const resetAt = NOW + 90_000
    expect(notice.content[0]?.text).toBe(
      `Fixer (patch the parser) is waiting for quota reset of anthropic/claude-sonnet until ${clockHHMM(resetAt)}; `
      + 'it will continue automatically. You can wait, cancel it, or ask the user whether to switch its model.',
    )
    expect(childParkNoticeText('Fixer', 'patch the parser', 'anthropic', 'claude-sonnet', resetAt))
      .toBe(notice.content[0]?.text)
    await vi.advanceTimersByTimeAsync(90_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('keeps queued child reports present when a parked parent resumes', async () => {
    const h = harness()
    const controller = new AbortController()
    const parentSession = fakeSession('parent')
    const parent = fakeAgent('parent', parentSession, controller)
    h.agents.set('parent', parent)
    const pending = h.requestError(payload(parent, controller, failure({
      providerRetryAfterMs: 45_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    // A child settlement report arrives while the parent is parked.
    parent.inject(createUserMessage({
      content: [{ type: 'text', text: 'Child report: done' }],
      source: { kind: 'user' },
    }))
    expect(parent.messages).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(45_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(parent.messages).toHaveLength(1)
    h.cleanup()
  })

  it('parks on a structured pool failure resetAt for quota/rate-limit categories', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure({
      code: 'PROVIDER_POOL_EXHAUSTED',
      message: 'pool exhausted',
      pool: {
        category: 'quota',
        scope: 'provider',
        resetAt: NOW + 90_000,
        attempts: [{ identity: 'k1', category: 'quota', detail: 'limit' }],
      },
    })), async () => undefined)
    await Promise.resolve()
    expect(session.events.at(-1)?.type).toBe('quota/parked')
    expect(session.events.at(-1)?.data).toMatchObject({
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 90_000, source: 'pool:quota',
    })
    await vi.advanceTimersByTimeAsync(90_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('does not park on a pool auth cooldown reset', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    const next = vi.fn(async () => undefined)
    await h.requestError(payload(agent, controller, failure({
      code: 'PROVIDER_POOL_EXHAUSTED',
      message: 'pool exhausted',
      pool: {
        category: 'auth',
        scope: 'provider',
        resetAt: NOW + 3_600_000,
        attempts: [{ identity: 'k1', category: 'auth', detail: 'expired key' }],
      },
    })), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(session.events).toEqual([])
    h.cleanup()
  })

  it('uses the resetAt from a classified llm/route-failure event when no relative hint is present', async () => {
    const h = harness()
    h.ctx.emit('llm/route-failure', {
      provider: 'anthropic', model: 'claude-sonnet', category: 'rate_limit',
      code: 'RATE_LIMIT', resetAt: NOW + 75_000,
    })
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure()), async () => undefined)
    await Promise.resolve()
    expect(session.events.at(-1)?.data).toMatchObject({
      resetAt: NOW + 75_000, source: 'route-failure-reset',
    })
    await vi.advanceTimersByTimeAsync(75_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('parks an exhausted chain until the earliest reset when every member reset came from route-failure events', async () => {
    const h = harness()
    h.ctx.emit('llm/route-failure', {
      provider: 'openai', model: 'gpt-a', category: 'quota', code: 'RATE_LIMIT', resetAt: NOW + 60_000,
    })
    h.ctx.emit('llm/route-failure', {
      provider: 'anthropic', model: 'claude-sonnet', category: 'rate_limit', code: 'RATE_LIMIT', resetAt: NOW + 120_000,
    })
    const controller = new AbortController()
    const session = fakeSession('root')
    session.append('step/start', { turn: 2, step: 3 })
    session.append('llm/attempt-failed', {
      provider: 'openai', model: 'gpt-a', code: 'RATE_LIMIT', message: 'limited', chain: 'stable', link: 1,
      next: { provider: 'anthropic', model: 'claude-sonnet' },
    }, { ignorable: true })
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure({
      code: 'MODEL_CHAIN_EXHAUSTED',
      message: 'model chain "stable" failed',
      provider: 'anthropic',
      model: 'claude-sonnet',
    })), async () => undefined)
    await Promise.resolve()
    expect(session.events.at(-1)?.type).toBe('quota/parked')
    expect(session.events.at(-1)?.data).toMatchObject({
      provider: 'openai', model: 'gpt-a', resetAt: NOW + 60_000, source: 'route-failure-reset',
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('re-arms a dangling parked record from persisted logs after a restart', async () => {
    const id = 'persisted-session'
    const persistedSession = fakeSession(id)
    persistedSession.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, source: 'retry-after', turn: 4, step: 2,
    })
    const h = harness({
      persistence: {
        list: async () => [{ header: { id } }],
        open: async () => ({
          read: async () => ({ events: persistedSession.events }),
          close: async () => undefined,
        }),
      },
    })
    await h.service.rearm()
    expect(h.resumeCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => { expect(h.resumeCalls).toEqual([{ resumeSessionId: id }]) })
    const resumed = h.agents.get(id) as unknown as FakeAgent
    expect(resumed.followups).toHaveLength(1)
    expect(resumed.events.some(event => event.type === 'quota/resumed')).toBe(true)
    const resumedEvent = resumed.events.find(event => event.type === 'quota/resumed')
    expect(resumedEvent?.data).toMatchObject({
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, outcome: 'reset',
    })
    h.cleanup()
  })
})
