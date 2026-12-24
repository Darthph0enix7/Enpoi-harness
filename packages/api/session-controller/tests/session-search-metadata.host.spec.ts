/**
 * `session.search` metadata matches title and session id across the whole
 * visible catalog without touching the content index, and every hit carries a
 * row summary so an unloaded Session can be rendered and opened. Content and
 * combined scopes keep the message-content matches and visibility rules.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import {
  SessionQueryEngine,
  SessionQueryError,
  type SessionSearchHit,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import { createSessionTestRemote, testSessionPersistence } from './test-remote.ts'

const sid = (value: string): SessionId => value as SessionId
const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

function header(id: string, cwd: string | null = '/project'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 100,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

function hit(id: string, snippet: string): SessionSearchHit {
  const session = header(id)
  return {
    header: session,
    live: false,
    persisted: true,
    bestMatch: {
      sessionId: session.id,
      seq: SessionSeq(1),
      type: 'user/message',
      time: 200,
      surface: 'current',
      snippet,
    },
  }
}

class SearchSessionQuery extends SessionQueryEngine {
  constructor(
    ctx: Context,
    private readonly search: (request: SessionSearchRequest) => Promise<unknown>,
  ) {
    super(ctx)
  }

  initialize(): Promise<void> {
    return this[Service.init]()
  }

  override searchSessions(request: SessionSearchRequest): ReturnType<SessionQueryEngine['searchSessions']> {
    return this.search(request) as ReturnType<SessionQueryEngine['searchSessions']>
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

type SearchMock = (request: SessionSearchRequest) => Promise<{ items: SessionSearchHit[] }>

const TITLES: Readonly<Record<string, string>> = {
  titled: 'Jarvis_Asisstant',
  other: 'Quarterly report',
  hidden: 'Jarvis elsewhere',
  subagent: 'Jarvis helper',
}

async function harness(
  search: SearchMock = vi.fn(async (_request: SessionSearchRequest): Promise<{ items: SessionSearchHit[] }> => ({ items: [] })),
) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.sessionProjections.register(titleProjectionDefinition)
  const cold = [
    header('titled', '/project'),
    header('other', '/project'),
    header('hidden', null),
    header('subagent', '/project'),
  ]
  ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
    list: () => Promise.resolve(cold.map((entry, index) => ({
      ...entry,
      ...(entry.id === sid('subagent') ? { origin: 'subagent' as const, parentSession: sid('titled') } : {}),
      createdAt: 100 + index,
    }))),
  }) as never)
  ctx.provide('sessionProjectionCache', {
    cachedSnapshot: (meta: SessionHeader, keys?: readonly string[] | ReadonlySet<string>) => {
      const wants = (key: string): boolean => {
        if (keys === undefined) return true
        return 'has' in keys ? keys.has(key) : keys.includes(key)
      }
      const values: Record<string, unknown> = {}
      const title = TITLES[meta.id]
      if (title !== undefined && wants('title')) values.title = title
      if (wants('sessionListMetadata')) {
        values.sessionListMetadata = { blank: false, lastPromptAt: 150 }
      }
      return { asOfSeq: SessionSeq(3), values }
    },
    cachedPredecessorTitle: () => undefined,
  } as never)
  ctx.provide('workspaceRegistry', {
    list: () => [{
      id: 'ws-main', path: '/project', title: 'Main project',
      sessionIds: [sid('titled'), sid('other'), sid('subagent')],
    }],
    archivedSessionIds: [],
  } as never)
  await new SearchSessionQuery(ctx, search).initialize()
  const remote = await createSessionTestRemote(ctx, defaults)
  return { ctx, remote, search }
}

describe('session.search metadata matches', () => {
  it('finds an unloaded Session by exact title, title part, and session id without invoking content search', async () => {
    const { ctx, remote, search } = await harness()
    const signal = new AbortController().signal
    for (const query of ['Jarvis_Asisstant', 'Jarvis', 'titled']) {
      const response = await remote.search({ query, scope: 'metadata' }, signal)
      if (!response.ok) throw new Error('metadata search failed')
      expect(response.value.items.map(item => item.sessionId)).toEqual([sid('titled')])
      expect(response.value.items[0]).toMatchObject({
        sessionId: sid('titled'),
        snippet: '',
        match: 'metadata',
        summary: {
          sessionId: sid('titled'),
          workspaceId: 'ws-main',
          workspaceTitle: 'Main project',
          projections: { values: { title: 'Jarvis_Asisstant' } },
        },
      })
    }
    expect(search).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('matches case-insensitively and excludes cwd-less Sessions', async () => {
    const { ctx, remote } = await harness()
    const signal = new AbortController().signal
    const response = await remote.search({ query: 'JARVIS', scope: 'metadata' }, signal)
    if (!response.ok) throw new Error('metadata search failed')
    expect(response.value.items.map(item => item.sessionId)).toEqual([sid('titled')])
    const hidden = await remote.search({ query: 'Jarvis elsewhere', scope: 'metadata' }, signal)
    if (!hidden.ok) throw new Error('metadata search failed')
    expect(hidden.value.items).toEqual([])
    await ctx.fiber.dispose()
  })

  it('keeps content scope content-only and attaches row summaries to content hits', async () => {
    const search = vi.fn(async (request: SessionSearchRequest) => ({
      items: request.query === 'matching' ? [hit('other', 'the matching answer')] : [],
    }))
    const { ctx, remote } = await harness(search)
    const signal = new AbortController().signal
    // Title matches do not leak into content-only scope.
    const titleQuery = await remote.search({ query: 'Jarvis', scope: 'content' }, signal)
    if (!titleQuery.ok) throw new Error('content search failed')
    expect(titleQuery.value.items).toEqual([])
    expect(search).toHaveBeenCalledOnce()

    const content = await remote.search({ query: 'matching', scope: 'content' }, signal)
    if (!content.ok) throw new Error('content search failed')
    expect(content.value.items).toHaveLength(1)
    expect(content.value.items[0]).toMatchObject({
      sessionId: sid('other'),
      snippet: 'the matching answer',
      match: 'content',
      summary: {
        sessionId: sid('other'),
        workspaceId: 'ws-main',
        projections: { values: { title: 'Quarterly report' } },
      },
    })
    await ctx.fiber.dispose()
  })

  it('returns title matches and content hits together for the legacy request without a scope', async () => {
    const search = vi.fn(async (request: SessionSearchRequest) => ({
      items: request.query === 'report' ? [hit('other', 'body match')] : [],
    }))
    const { ctx, remote } = await harness(search)
    const response = await remote.search({ query: 'Jarvis' }, new AbortController().signal)
    if (!response.ok) throw new Error('combined search failed')
    // Title match has no content hit, so content search is still consulted for this query.
    expect(search).toHaveBeenCalledOnce()
    expect(response.value.items.map(item => item.sessionId)).toEqual([sid('titled')])

    const both = await remote.search({ query: 'report' }, new AbortController().signal)
    if (!both.ok) throw new Error('combined search failed')
    expect(both.value.items.map(item => item.sessionId)).toEqual([sid('other')])
    await ctx.fiber.dispose()
  })

  it('reports a building content index with its own code instead of a generic failure', async () => {
    const { ctx, remote } = await harness(async () => {
      throw new SessionQueryError('session search index is building; retry shortly', 'SESSION_QUERY_INDEXING')
    })
    const response = await remote.search({ query: 'zephyr', scope: 'content' }, new AbortController().signal)
    expect(response).toMatchObject({
      ok: false,
      error: { code: 'session/search-indexing' },
    })
    await ctx.fiber.dispose()
  })

  it('rejects an invalid scope as a bad request before searching', async () => {
    const { ctx, remote, search } = await harness()
    const response = await remote.search(
      { query: 'Jarvis', scope: 'nonsense' as never },
      new AbortController().signal,
    )
    expect(response).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    expect(search).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })
})
