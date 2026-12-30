import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type LlmFailure } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  apply, childParkNoticeText, childResumeNoticeText, formatClockWithZone, formatRelativeDelay,
  type Config, type QuotaParkService,
} from '../src/quota-park.ts'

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
    list(): Promise<readonly {
      header: { id: string }
      revision?: string
      sizeBytes?: number
      location?: { kind: string; path: string }
    }[]>
    open(id: string, access: 'read'): Promise<{
      read(): Promise<{ events: readonly SessionEvent[] }>
      close(): Promise<void>
    }>
  }
  resumeCalls: { resumeSessionId: string }[]
  cleanup: () => void
}

function harness(options: {
  parkMaxHours?: number
  parkMinSeconds?: number
  parentNoticeDelaySeconds?: number
  persistence?: Harness['persistence']
  resumeAgent?: (id: string) => Agent
} = {}): Harness {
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
    parkMinSeconds: { get: () => options.parkMinSeconds ?? 60 },
    parentNoticeDelaySeconds: { get: () => options.parentNoticeDelaySeconds ?? 60 },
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

let tempHome: string
let previousDshHome: string | undefined

function journalPath(): string {
  return join(tempHome, 'cache', 'quota-parks.json')
}

function readJournalEntries(): { sessionId: string; resetAt: number }[] {
  if (!existsSync(journalPath())) return []
  const parsed = JSON.parse(readFileSync(journalPath(), 'utf8')) as { entries?: { sessionId: string; resetAt: number }[] }
  return parsed.entries ?? []
}

function writeJournalEntries(entries: { sessionId: string; resetAt: number }[]): void {
  mkdirSync(join(tempHome, 'cache'), { recursive: true })
  writeFileSync(journalPath(), `${JSON.stringify({ version: 1, entries })}\n`)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  previousDshHome = process.env.DSH_HOME
  tempHome = mkdtempSync(join(tmpdir(), 'quota-park-'))
  process.env.DSH_HOME = tempHome
})
afterEach(() => {
  vi.useRealTimers()
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  rmSync(tempHome, { recursive: true, force: true })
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

  it('records the real provider/model from the session request header when the failure and payload carry none', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    ;(session as unknown as { requestHeader: () => unknown }).requestHeader = () => ({
      config: { provider: 'cliproxyapi', model: 'gpt-6.3-astra' },
    })
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, {
      code: 'QUOTA',
      status: 429,
      message: '429: {"type":"usage_limit_reached","resets_in_seconds":120}',
      providerRetryAfterMs: 120_000,
      providerRetryAfterSource: 'body:resets_in_seconds',
    } as LlmFailure, { provider: '', model: '' }), async () => undefined)
    await Promise.resolve()
    expect(session.events.at(-1)?.type).toBe('quota/parked')
    expect(session.events.at(-1)?.data).toMatchObject({
      provider: 'cliproxyapi',
      model: 'gpt-6.3-astra',
      resetAt: NOW + 120_000,
      source: 'body:resets_in_seconds',
    })
    await vi.advanceTimersByTimeAsync(120_000)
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
      message: '429: {"type":"usage_limit_reached","limit_window_minutes":300,"resets_in_seconds":120}',
      providerRetryAfterMs: 120_000,
      providerRetryAfterSource: 'body:resets_in_seconds',
    } as LlmFailure, { provider: 'cliproxyapi', model: 'gpt-6.3-astra' }), async () => undefined)
    await Promise.resolve()
    expect(parent.messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(parent.messages).toHaveLength(1)
    const notice = parent.messages[0] as { content: { text?: string }[] }
    const text = notice.content[0]?.text ?? ''
    expect(text).toContain('cliproxyapi/gpt-6.3-astra')
    expect(text).toContain(`until ${formatClockWithZone(NOW + 120_000)}`)
    expect(text).toContain('(in 1 min)')
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(text).not.toContain('unknown')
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
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'retry-after',
    })), next)
    await Promise.resolve()
    expect(h.service.cancel('root' as never)).toBe(true)
    await expect(pending).resolves.toBeUndefined()
    expect(next).not.toHaveBeenCalled()
    expect(session.events.map(event => event.type)).toEqual(['quota/parked', 'quota/resumed'])
    expect(session.events[1]?.data).toMatchObject({ outcome: 'cancelled' })
    await vi.advanceTimersByTimeAsync(90_000)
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

  it('parks on the members that can recover when another member is retired', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    session.append('step/start', { turn: 2, step: 3 })
    session.append('llm/attempt-failed', {
      provider: 'openai', model: 'old-1', code: 'PROVIDER_MODEL_OUTAGE', status: 410,
      message: '410: {"type":"ModelDeprecated","message":"Model old-1 has been deprecated."}', chain: 'stable', link: 1,
      next: { provider: 'anthropic', model: 'claude-sonnet' },
    }, { ignorable: true })
    const agent = fakeAgent('root', session, controller)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(agent, controller, failure({
      code: 'MODEL_CHAIN_EXHAUSTED',
      message: 'model chain "stable" failed',
      provider: 'anthropic',
      model: 'claude-sonnet',
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'pool:rate_limit',
    })), next)
    await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
    expect(session.events.at(-1)?.type).toBe('quota/parked')
    await vi.advanceTimersByTimeAsync(90_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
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
    // Debounced: the parent hears nothing before parentNoticeDelaySeconds.
    expect(parent.messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(parent.messages).toHaveLength(1)
    const notice = parent.messages[0] as { content: { text?: string }[]; source: { kind: string } }
    expect(notice.source.kind).toBe('quota-park')
    const resetAt = NOW + 90_000
    expect(notice.content[0]?.text).toBe(
      `Fixer (patch the parser) is waiting for quota reset of anthropic/claude-sonnet until ${formatClockWithZone(resetAt)} `
      + `(${formatRelativeDelay(30_000)}); it will continue automatically. `
      + 'You can wait, cancel it, or ask the user whether to switch its model.',
    )
    expect(childParkNoticeText('Fixer', 'patch the parser', 'anthropic', 'claude-sonnet', resetAt, NOW + 60_000))
      .toBe(notice.content[0]?.text)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    // The parent is told the child resumed so its picture is never stale.
    expect(parent.messages).toHaveLength(2)
    const resumed = parent.messages[1] as { content: { text?: string }[]; source: { kind: string; summary?: string } }
    expect(resumed.source.kind).toBe('quota-park')
    expect(resumed.content[0]?.text).toBe(
      childResumeNoticeText('Fixer', 'patch the parser', 'anthropic', 'claude-sonnet', 'reset', resetAt),
    )
    expect(resumed.content[0]?.text).toContain(`resumed at ${formatClockWithZone(resetAt)}`)
    h.cleanup()
  })

  it('keeps queued child reports present when a parked parent resumes', async () => {
    const h = harness()
    const controller = new AbortController()
    const parentSession = fakeSession('parent')
    const parent = fakeAgent('parent', parentSession, controller)
    h.agents.set('parent', parent)
    const pending = h.requestError(payload(parent, controller, failure({
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    // A child settlement report arrives while the parent is parked.
    parent.inject(createUserMessage({
      content: [{ type: 'text', text: 'Child report: done' }],
      source: { kind: 'user' },
    }))
    expect(parent.messages).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(90_000)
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

  it('does not park on a monthly billing-period plan allowance failure', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root-monthly')
    const agent = fakeAgent('root-monthly', session, controller)
    h.agents.set(agent.id, agent)
    const next = vi.fn(async () => undefined)
    const result = await h.requestError(payload(agent, controller, failure({
      code: 'QUOTA',
      message: '403 Your Vercel Token Pass credits are used up until your next billing cycle.',
      pool: {
        category: 'quota',
        scope: 'key',
        resetAt: NOW + 6 * 3600_000,
        attempts: [{ identity: 'k1', category: 'quota', detail: 'monthly allowance used up' }],
      },
    }), { provider: 'vercel-token-pass', model: 'zai/glm-5.3' }), next)
    // The 6h cooldown is a local default, not a provider reset to park against.
    expect(result).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(1)
    expect(session.events.some(event => event.type === 'quota/parked')).toBe(false)
    await vi.advanceTimersByTimeAsync(6 * 3600_000)
    expect(session.events.some(event => event.type === 'quota/parked')).toBe(false)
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

  it('never parks or notifies on the live unknown-category pool exhaustion payload', async () => {
    const h = harness()
    const controller = new AbortController()
    const childSession = fakeSession('child', { origin: 'subagent', parentSession: 'parent' })
    childSession.append('subagent/descriptor', {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'Fixer: patch the parser',
    }, { ignorable: true })
    const child = fakeAgent('child', childSession, controller)
    const parent = fakeAgent('parent', fakeSession('parent'), new AbortController())
    h.agents.set('parent', parent)
    h.agents.set('child', child)
    const next = vi.fn(async () => ({ kind: 'retry' as const }))
    // Exact live 2.62 payload: the enriched pool diagnostic text was parsed as
    // a `message:resets-in` provider hint, but the pool category is `unknown`
    // (a key cooldown computed after a connection error), not a quota window.
    const liveFailure = {
      code: 'PROVIDER_POOL_EXHAUSTED',
      message: 'llm-pi-ai: provider "opencode-go" exhausted its credential pool after 1 attempt(s): '
        + 'Connection error. (soonest reset in 15s, prio-1 pri-1 reset at 2026-12-01T10:00:15.000Z; '
        + 'pri-1 reset at 2026-12-01T10:00:15.000Z (in 15s, last: Connection error.))',
      providerRetryAfterMs: 15_000,
      providerRetryAfterSource: 'message:resets-in',
      pool: {
        category: 'unknown',
        scope: 'key',
        resetAt: NOW + 15_000,
        attempts: [{ identity: 'pri-1', category: 'unknown', detail: 'Connection error.' }],
      },
    } as LlmFailure
    const result = await h.requestError(
      payload(child, controller, liveFailure, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
      next,
    )
    expect(result).toEqual({ kind: 'retry' })
    expect(next).toHaveBeenCalledTimes(1)
    expect(childSession.events.some(event => event.type === 'quota/parked')).toBe(false)
    expect(h.emitted).toEqual([])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(parent.messages).toHaveLength(0)
    h.cleanup()
  })

  it('never parks on a pool cooldown for transient provider_5xx/timeout/idle categories', async () => {
    for (const category of ['provider_5xx', 'timeout', 'idle'] as const) {
      const h = harness()
      const controller = new AbortController()
      const session = fakeSession(`root-${category}`)
      const agent = fakeAgent(`root-${category}`, session, controller)
      h.agents.set(agent.id, agent)
      const next = vi.fn(async () => undefined)
      await h.requestError(payload(agent, controller, failure({
        code: 'PROVIDER_POOL_EXHAUSTED',
        message: 'pool exhausted',
        providerRetryAfterMs: 90_000,
        providerRetryAfterSource: 'retry-after',
        pool: {
          category,
          scope: 'key',
          resetAt: NOW + 90_000,
          attempts: [{ identity: 'k1', category, detail: 'transient' }],
        },
      })), next)
      expect(next).toHaveBeenCalledTimes(1)
      expect(session.events).toEqual([])
      h.cleanup()
    }
  })

  it('parks a genuine 429 usage_limit_reached, notifies the parent, and sends a resumed follow-up', async () => {
    const h = harness()
    const controller = new AbortController()
    const childSession = fakeSession('child', { origin: 'subagent', parentSession: 'parent' })
    childSession.append('subagent/descriptor', {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'Fixer: patch the parser',
    }, { ignorable: true })
    const child = fakeAgent('child', childSession, controller)
    const parent = fakeAgent('parent', fakeSession('parent'), new AbortController())
    h.agents.set('parent', parent)
    h.agents.set('child', child)
    const next = vi.fn(async () => undefined)
    const liveQuota = {
      code: 'QUOTA',
      status: 429,
      message: '429: {"type":"usage_limit_reached","limit_window_minutes":300,"resets_in_seconds":8003}',
      providerRetryAfterMs: 8_003_000,
      providerRetryAfterSource: 'body:resets_in_seconds',
      pool: {
        category: 'quota',
        scope: 'key',
        resetAt: NOW + 8_003_000,
        attempts: [{ identity: 'pri-1', category: 'quota', detail: 'usage_limit_reached' }],
      },
    } as LlmFailure
    const pending = h.requestError(
      payload(child, controller, liveQuota, { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
      next,
    )
    await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
    expect(childSession.events.at(-1)?.type).toBe('quota/parked')
    expect(childSession.events.at(-1)?.data).toMatchObject({
      provider: 'opencode-go', model: 'deepseek-v4.1-flash', resetAt: NOW + 8_003_000, source: 'body:resets_in_seconds',
    })
    expect(parent.messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(parent.messages).toHaveLength(1)
    const waiting = parent.messages[0] as { content: { text?: string }[] }
    const waitingText = waiting.content[0]?.text ?? ''
    expect(waitingText).toContain('until ' + formatClockWithZone(NOW + 8_003_000))
    expect(waitingText).toContain('(in 2 h 12 min)')
    await vi.advanceTimersByTimeAsync(8_003_000 - 60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(parent.messages).toHaveLength(2)
    const resumed = parent.messages[1] as { content: { text?: string }[] }
    expect(resumed.content[0]?.text).toBe(
      `Fixer (patch the parser) resumed at ${formatClockWithZone(NOW + 8_003_000)} after waiting for the quota reset of opencode-go/deepseek-v4.1-flash; it is continuing its task.`,
    )
    expect(childSession.events.at(-1)?.type).toBe('quota/resumed')
    expect(childSession.events.at(-1)?.data).toMatchObject({ outcome: 'reset', resumedAt: NOW + 8_003_000 })
    h.cleanup()
  })

  it('uses the newest failure of each member instead of an old short reset from the same step', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    const next = vi.fn(async () => undefined)
    const attempt = (extra: Record<string, unknown> = {}): void => {
      session.append('llm/attempt-failed', {
        provider: 'kilo', model: 'one', code: 'RATE_LIMIT', message: 'limited', chain: 'free', link: 1,
        next: { provider: 'kilo', model: 'two' }, ...extra,
      }, { ignorable: true })
    }
    session.append('step/start', { turn: 2, step: 3 })
    attempt({ providerRetryAfterMs: 1_000, providerRetryAfterSource: 'retry-after' })
    await vi.advanceTimersByTimeAsync(20_000)
    // The provider now limits every member and names no reset; only the local cooldown is known.
    attempt()
    for (const model of ['one', 'two']) {
      h.ctx.emit('llm/route-failure', {
        provider: 'kilo', model, category: 'rate_limit', code: 'RATE_LIMIT', resetAt: Date.now() + 50_000,
      } as never)
    }
    let settled = false
    const pending = h.requestError(payload(agent, controller, failure({
      code: 'MODEL_CHAIN_EXHAUSTED', message: 'model chain "free" failed', provider: 'kilo', model: 'two',
    }), { provider: 'kilo', model: 'two' }), next).finally(() => { settled = true })
    await vi.advanceTimersByTimeAsync(49_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(next).not.toHaveBeenCalled()
    h.cleanup()
  })

  it('waits longer each time when one step keeps meeting very short resets', async () => {
    const h = harness()
    const controller = new AbortController()
    const agent = fakeAgent('root', fakeSession('root'), controller)
    const next = vi.fn(async () => undefined)
    const limited = failure({ providerRetryAfterMs: 1_000, providerRetryAfterSource: 'retry-after' })
    const waits: number[] = []
    for (let round = 0; round < 7; round += 1) {
      const started = Date.now()
      let ended: number | undefined
      const pending = h.requestError(payload(agent, controller, limited), next).then(() => { ended = Date.now() })
      while (ended === undefined) await vi.advanceTimersByTimeAsync(500)
      await pending
      waits.push(Math.round((ended - started) / 1_000))
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30])
    expect(next).not.toHaveBeenCalled()
    h.cleanup()
  })

  it('retries soon when the only known reset of a member already passed during the round', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    session.append('step/start', { turn: 2, step: 3 })
    session.append('llm/attempt-failed', {
      provider: 'kilo', model: 'one', code: 'RATE_LIMIT', message: 'limited', chain: 'free', link: 1,
      next: { provider: 'kilo', model: 'two' }, providerRetryAfterMs: 1_000, providerRetryAfterSource: 'retry-after',
    }, { ignorable: true })
    await vi.advanceTimersByTimeAsync(5_000)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(agent, controller, failure({
      code: 'MODEL_CHAIN_EXHAUSTED', message: 'model chain "free" failed', provider: 'kilo', model: 'two',
      providerRetryAfterMs: 40_000, providerRetryAfterSource: 'retry-after',
    }), { provider: 'kilo', model: 'two' }), next)
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(next).not.toHaveBeenCalled()
    h.cleanup()
  })

  it('stops waiting in-line once one step has waited for the configured maximum', async () => {
    const h = harness()
    const controller = new AbortController()
    const agent = fakeAgent('root', fakeSession('root'), controller)
    const next = vi.fn(async () => undefined)
    const limited = failure({ providerRetryAfterMs: 30_000, providerRetryAfterSource: 'pool:rate_limit' })
    let waits = 0
    while (next.mock.calls.length === 0 && waits < 50) {
      const pending = h.requestError(payload(agent, controller, limited), next)
      await vi.advanceTimersByTimeAsync(30_000)
      if (await pending !== undefined) waits += 1
    }
    expect(waits).toBe(20)
    expect(next).toHaveBeenCalledTimes(1)
    // A later step gets its own allowance.
    const later = h.requestError(payload(agent, controller, limited, { step: 4 }), next)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(later).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('sends no parent notice for a short park below the minimum and below the notice debounce', async () => {
    const h = harness()
    const controller = new AbortController()
    const childSession = fakeSession('child', { origin: 'subagent', parentSession: 'parent' })
    childSession.append('subagent/descriptor', {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'Fixer: patch the parser',
    }, { ignorable: true })
    const child = fakeAgent('child', childSession, controller)
    const parent = fakeAgent('parent', fakeSession('parent'), new AbortController())
    h.agents.set('parent', parent)
    h.agents.set('child', child)
    const next = vi.fn(async () => undefined)
    const pending = h.requestError(payload(child, controller, failure({
      providerRetryAfterMs: 30_000,
      providerRetryAfterSource: 'retry-after',
    })), next)
    await Promise.resolve()
    const parkEvents = () => childSession.events.filter(event => event.type === 'quota/parked' || event.type === 'quota/resumed')
    expect(parkEvents()).toEqual([])
    expect(h.emitted).toEqual([])
    expect(parent.messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(next).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(parent.messages).toHaveLength(0)
    expect(parkEvents()).toEqual([])
    h.cleanup()
  })

  it('sends no parent notice for a park that ends before the notice delay even when it is durable', async () => {
    const h = harness({ parkMinSeconds: 10, parentNoticeDelaySeconds: 60 })
    const controller = new AbortController()
    const childSession = fakeSession('child', { origin: 'subagent', parentSession: 'parent' })
    childSession.append('subagent/descriptor', {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'Fixer: patch the parser',
    }, { ignorable: true })
    const child = fakeAgent('child', childSession, controller)
    const parent = fakeAgent('parent', fakeSession('parent'), new AbortController())
    h.agents.set('parent', parent)
    h.agents.set('child', child)
    const pending = h.requestError(payload(child, controller, failure({
      providerRetryAfterMs: 30_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(childSession.events.at(-1)?.type).toBe('quota/parked')
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(parent.messages).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(parent.messages).toHaveLength(0)
    h.cleanup()
  })

  it('re-arms a dangling parked record from persisted logs after a restart', async () => {
    const id = 'persisted-session'
    const persistedSession = fakeSession(id)
    persistedSession.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, source: 'retry-after', turn: 4, step: 2,
    })
    const artifact = join(tempHome, 'persisted-session.jsonl')
    writeFileSync(artifact, '{}\n')
    utimesSync(artifact, new Date(NOW), new Date(NOW))
    const h = harness({
      persistence: {
        list: async () => [{
          header: { id },
          revision: 'rev-1',
          sizeBytes: 1_000,
          location: { kind: 'jsonl', path: artifact },
        }],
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

  it('journals a parked chat and removes the entry when the park resumes', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 60_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(readJournalEntries()).toEqual([{ sessionId: 'root', resetAt: NOW + 60_000 }])
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    expect(readJournalEntries()).toEqual([])
    h.cleanup()
  })

  it('removes the journal entry when a park is cancelled or aborted', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(readJournalEntries()).toHaveLength(1)
    expect(h.service.cancel('root' as never)).toBe(true)
    await expect(pending).resolves.toBeUndefined()
    expect(readJournalEntries()).toEqual([])
    h.cleanup()

    const h2 = harness()
    const controller2 = new AbortController()
    const session2 = fakeSession('root2')
    const agent2 = fakeAgent('root2', session2, controller2)
    h2.agents.set('root2', agent2)
    const pending2 = h2.requestError(payload(agent2, controller2, failure({
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(readJournalEntries()).toHaveLength(1)
    controller2.abort(new Error('aborted'))
    await expect(pending2).resolves.toBeUndefined()
    expect(readJournalEntries()).toEqual([])
    h2.cleanup()
  })

  it('keeps the journal entry when an orderly shutdown finishes an active park', async () => {
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    void h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 60_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(readJournalEntries()).toEqual([{ sessionId: 'root', resetAt: NOW + 60_000 }])
    h.cleanup()
    expect(readJournalEntries()).toEqual([{ sessionId: 'root', resetAt: NOW + 60_000 }])
  })

  it('re-arms only the journaled chat after a restart with many stored chats', async () => {
    const first = harness()
    const controller = new AbortController()
    const parkedSession = fakeSession('parked')
    const parkedAgent = fakeAgent('parked', parkedSession, controller)
    first.agents.set('parked', parkedAgent)
    void first.requestError(payload(parkedAgent, controller, failure({
      providerRetryAfterMs: 90_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    first.cleanup()
    expect(readJournalEntries()).toEqual([{ sessionId: 'parked', resetAt: NOW + 90_000 }])

    const opened: string[] = []
    const stored = fakeSession('parked')
    stored.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 90_000, source: 'retry-after', turn: 2, step: 3,
    })
    const many = Array.from({ length: 200 }, (_, index) => ({
      header: { id: `chat-${index}` },
      revision: `rev-${index}`,
      sizeBytes: 1_000,
      location: { kind: 'jsonl', path: join(tempHome, `chat-${index}.jsonl`) },
    }))
    const second = harness({
      persistence: {
        list: async () => [...many, { header: { id: 'parked' }, revision: 'rev-parked', sizeBytes: 1_000 }],
        open: async (id) => {
          opened.push(id)
          return {
            read: async () => ({ events: id === 'parked' ? stored.events : [] }),
            close: async () => undefined,
          }
        },
      },
    })
    await second.service.rearm()
    expect(opened).toEqual(['parked'])
    await vi.advanceTimersByTimeAsync(90_000)
    await vi.waitFor(() => { expect(second.resumeCalls).toEqual([{ resumeSessionId: 'parked' }]) })
    expect(readJournalEntries()).toEqual([])
    second.cleanup()
  })

  it('drops journal entries whose chat is missing or no longer dangling', async () => {
    writeJournalEntries([
      { sessionId: 'missing', resetAt: NOW + 30_000 },
      { sessionId: 'resumed', resetAt: NOW + 30_000 },
    ])
    const resumedSession = fakeSession('resumed')
    resumedSession.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, source: 'retry-after', turn: 2, step: 3,
    })
    resumedSession.append('quota/resumed', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, outcome: 'reset', resumedAt: NOW + 1_000, turn: 2, step: 3,
    })
    const opened: string[] = []
    const h = harness({
      persistence: {
        list: async () => [{ header: { id: 'missing' } }, { header: { id: 'resumed' } }],
        open: async (id) => {
          opened.push(id)
          if (id === 'missing') throw new Error('ENOENT')
          return { read: async () => ({ events: resumedSession.events }), close: async () => undefined }
        },
      },
    })
    await h.service.rearm()
    expect(opened).toEqual(['missing', 'resumed'])
    expect(readJournalEntries()).toEqual([])
    expect(h.resumeCalls).toEqual([])
    h.cleanup()
  })

  it('continues past a chat that fails to open and does not retry it', async () => {
    writeJournalEntries([
      { sessionId: 'broken', resetAt: NOW + 30_000 },
      { sessionId: 'good', resetAt: NOW + 30_000 },
    ])
    const goodSession = fakeSession('good')
    goodSession.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, source: 'retry-after', turn: 2, step: 3,
    })
    const opened: string[] = []
    const h = harness({
      persistence: {
        list: async () => [{ header: { id: 'broken' } }, { header: { id: 'good' } }],
        open: async (id) => {
          opened.push(id)
          if (id === 'broken') throw new Error('corrupt log')
          return { read: async () => ({ events: goodSession.events }), close: async () => undefined }
        },
      },
    })
    await h.service.rearm()
    expect(opened).toEqual(['broken', 'good'])
    expect(readJournalEntries()).toEqual([{ sessionId: 'good', resetAt: NOW + 30_000 }])
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => { expect(h.resumeCalls).toEqual([{ resumeSessionId: 'good' }]) })
    expect(opened).toEqual(['broken', 'good'])
    h.cleanup()
  })

  it('runs one bounded upgrade pass when no journal exists and writes the journal', async () => {
    const oldPath = join(tempHome, 'old.jsonl')
    const recentPath = join(tempHome, 'recent.jsonl')
    writeFileSync(oldPath, '{}\n')
    writeFileSync(recentPath, '{}\n')
    const oldTime = new Date(NOW - 13 * 3_600_000)
    utimesSync(oldPath, oldTime, oldTime)
    const recentTime = new Date(NOW)
    utimesSync(recentPath, recentTime, recentTime)
    const recentSession = fakeSession('recent')
    recentSession.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, source: 'retry-after', turn: 2, step: 3,
    })
    const oldSnapshots = Array.from({ length: 100 }, (_, index) => ({
      header: { id: `old-${index}` },
      revision: `rev-${index}`,
      sizeBytes: 1_000,
      location: { kind: 'jsonl', path: oldPath },
    }))
    const opened: string[] = []
    const h = harness({
      persistence: {
        list: async () => [
          ...oldSnapshots,
          { header: { id: 'recent' }, revision: 'rev-recent', sizeBytes: 1_000, location: { kind: 'jsonl', path: recentPath } },
          { header: { id: 'pending' }, revision: 'rev-pending' },
        ],
        open: async (id) => {
          opened.push(id)
          return { read: async () => ({ events: id === 'recent' ? recentSession.events : [] }), close: async () => undefined }
        },
      },
    })
    await h.service.rearm()
    expect(opened).toEqual(['recent'])
    expect(readJournalEntries()).toEqual([{ sessionId: 'recent', resetAt: NOW + 30_000 }])
    opened.length = 0
    await h.service.rearm()
    expect(opened).toEqual(['recent'])
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => { expect(h.resumeCalls).toEqual([{ resumeSessionId: 'recent' }]) })
    h.cleanup()
  })

  it('calls the persistence service as methods of its own instance', async () => {
    const path = join(tempHome, 'bound.jsonl')
    writeFileSync(path, '{}\n')
    utimesSync(path, new Date(NOW), new Date(NOW))
    const stored = fakeSession('bound')
    stored.append('quota/parked', {
      provider: 'anthropic', model: 'claude-sonnet', resetAt: NOW + 30_000, source: 'retry-after', turn: 2, step: 3,
    })
    // The real service keeps its state on `this`; a detached call loses it.
    class StatefulPersistence {
      private readonly snapshots = [{ header: { id: 'bound' }, sizeBytes: 3, location: { kind: 'jsonl', path } }]
      private readonly events = stored.events
      async list() { return this.snapshots }
      async open(_id: string) {
        const events = this.events
        return { read: async () => ({ events }), close: async () => undefined }
      }
    }
    const h = harness({ persistence: new StatefulPersistence() as unknown as NonNullable<Harness['persistence']> })
    await h.service.rearm()
    expect(readJournalEntries()).toEqual([{ sessionId: 'bound', resetAt: NOW + 30_000 }])
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.waitFor(() => { expect(h.resumeCalls).toEqual([{ resumeSessionId: 'bound' }]) })
    h.cleanup()
  })

  it('starts and parks when the journal is corrupt', async () => {
    mkdirSync(join(tempHome, 'cache'), { recursive: true })
    writeFileSync(journalPath(), '{not json')
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 60_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(session.events.map(event => event.type)).toEqual(['quota/parked'])
    expect(readJournalEntries()).toEqual([{ sessionId: 'root', resetAt: NOW + 60_000 }])
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })

  it('parks when the journal cannot be written', async () => {
    writeFileSync(join(tempHome, 'cache'), 'not a directory')
    const h = harness()
    const controller = new AbortController()
    const session = fakeSession('root')
    const agent = fakeAgent('root', session, controller)
    h.agents.set('root', agent)
    const pending = h.requestError(payload(agent, controller, failure({
      providerRetryAfterMs: 60_000,
      providerRetryAfterSource: 'retry-after',
    })), async () => undefined)
    await Promise.resolve()
    expect(session.events.map(event => event.type)).toEqual(['quota/parked'])
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(pending).resolves.toEqual({ kind: 'retry', sameRoute: true })
    h.cleanup()
  })
})
