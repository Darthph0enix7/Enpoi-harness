/**
 * Client workspace-scoped windows: bounded first pages per opened Workspace,
 * independent cursors, visible failures with retry, removals during a pull,
 * and search results carrying row summaries without older-window walks.
 */

import { describe, expect, onTestFinished } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { ok, type RemoteMock } from '@deepseek-ai/dsh-remote-mock'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import { SessionManager } from '../src/client/sessions/manager.ts'
import type { SessionRemotes } from '../src/client/sessions/remotes.ts'
import { err, sessionWorld } from './remote/session.client.ts'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

const S1 = 'ws-s1' as SessionId
const S2 = 'ws-s2' as SessionId
const S3 = 'ws-s3' as SessionId
const quiet = 'workspace-quiet' as WorkspaceId
const busy = 'workspace-busy' as WorkspaceId
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })

function summary(sessionId: SessionId, updatedAt: number, extra: Record<string, unknown> = {}) {
  return { agentAvailable: true, sessionId, updatedAt, running: false, blank: false, ...extra }
}

function makeManager(mock: RemoteMock, remote: unknown): SessionManager {
  mock.load(sessionWorld)
  return new SessionManager(remote as SessionRemotes)
}

describe('SessionManager workspace windows', () => {
  it('fetches one Workspace newest-first with its own cursor and never walks the global catalog', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list
      .mockResolvedValueOnce(ok({ items: [
        summary(S2, 200) as never,
        summary(S1, 100) as never,
      ], nextCursor: '2' } as never))
      .mockResolvedValueOnce(ok({ items: [summary(S3, 50) as never] } as never))

    const first = manager.loadWorkspace(quiet)
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'loading', error: null })
    await first
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S2, S1])
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'ready', hasMore: true })
    expect(remote.session.list).toHaveBeenNthCalledWith(1, {
      workspaceId: quiet,
      rootsOnly: true,
    })
    expect(remote.session.list).toHaveBeenCalledTimes(1)

    await manager.loadWorkspace(quiet)
    expect(remote.session.list).toHaveBeenNthCalledWith(2, {
      workspaceId: quiet,
      rootsOnly: true,
      cursor: '2',
    })
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S2, S1, S3])
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'ready', hasMore: false })

    // Exhausted: no further call, and the global window cursor never moved.
    await manager.loadWorkspace(quiet)
    expect(remote.session.list).toHaveBeenCalledTimes(2)
    expect(manager.getListSnapshot().hasMore).toBe(false)
  })

  it('keeps two open Workspace windows independent and shares one list per scope', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockImplementation(async (request: { workspaceId?: WorkspaceId }) => {
      if (request.workspaceId === busy) return ok({ items: [summary(S1, 300) as never] } as never)
      if (request.workspaceId === quiet) return ok({ items: [summary(S2, 100), summary(S3, 50)] as never } as never)
      return ok({ items: [] } as never)
    })

    const first = manager.loadWorkspace(busy)
    const again = manager.loadWorkspace(busy)
    expect(again).toBe(first)
    await Promise.all([first, manager.loadWorkspace(quiet)])

    expect(remote.session.list).toHaveBeenCalledTimes(2)
    expect(manager.getListSnapshot().workspaceWindows?.[busy]).toMatchObject({ phase: 'ready', hasMore: false })
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'ready', hasMore: false })
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1, S2, S3])
  })

  it('surfaces a failed Workspace page and retries the failed page on demand', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    const failure = new RemoteError('gateway/internal', 'workspace list exploded', {})
    remote.session.list
      .mockResolvedValueOnce(err(failure) as never)
      .mockResolvedValueOnce(ok({ items: [summary(S1, 100) as never], nextCursor: '1' } as never))
      .mockResolvedValueOnce(err(failure) as never)
      .mockResolvedValueOnce(ok({ items: [summary(S2, 50) as never] } as never))

    await manager.loadWorkspace(quiet)
    const failed = manager.getListSnapshot().workspaceWindows?.[quiet]
    expect(failed).toMatchObject({ phase: 'error', error: { code: 'gateway/internal', message: 'workspace list exploded' } })
    expect(manager.getListSnapshot().items).toEqual([])

    await manager.loadWorkspace(quiet)
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])
    expect(remote.session.list).toHaveBeenNthCalledWith(2, { workspaceId: quiet, rootsOnly: true })

    await manager.loadWorkspace(quiet)
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'error', error: failure })
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])
    expect(remote.session.list).toHaveBeenNthCalledWith(3, {
      workspaceId: quiet,
      rootsOnly: true,
      cursor: '1',
    })

    await manager.loadWorkspace(quiet)
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1, S2])
    expect(remote.session.list).toHaveBeenNthCalledWith(4, {
      workspaceId: quiet,
      rootsOnly: true,
      cursor: '1',
    })
  })

  it('removes a Session removed while its Workspace page is in flight', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof remote.session.list>>>()
    remote.session.list.mockReturnValueOnce(gate.promise)
    const loading = manager.loadWorkspace(quiet)
    manager.handleSessionRemoved(S2)
    gate.resolve(ok({ items: [summary(S1, 200) as never, summary(S2, 100) as never] } as never))
    await loading
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])
  })

  it('search returns Host row summaries without pulling older list windows and forwards an explicit scope', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockResolvedValueOnce(ok({ items: [summary(S1, 200) as never], nextCursor: '1' } as never))
    await manager.refreshList()
    remote.session.list.mockClear()

    const row = {
      sessionId: S2,
      updatedAt: 150,
      running: false,
      blank: false,
      agentAvailable: false,
      workspaceId: 'ws',
      workspaceTitle: 'WS',
      projections: { kind: 'cached' as const, asOfSeq: -1, values: { title: 'Unloaded title' } },
    }
    remote.session.search.mockResolvedValueOnce(ok({
      items: [{
        sessionId: S2,
        snippet: '',
        match: 'metadata',
        summary: row,
      }],
      hasMore: false,
    }) as never)
    const signal = new AbortController().signal
    const result = await manager.search('unloaded', signal, 'metadata')
    expect(result).toMatchObject({ ok: true, value: { items: [{
      sessionId: S2,
      snippet: '',
      match: 'metadata',
      summary: { sessionId: S2, title: 'Unloaded title', updatedAt: 150 },
    }] } })
    expect(remote.session.search).toHaveBeenCalledWith({ query: 'unloaded', scope: 'metadata' }, signal)
    expect(remote.session.list).not.toHaveBeenCalled()

    remote.session.search.mockResolvedValueOnce(ok({
      items: [{ sessionId: S2, snippet: 'body hit', match: 'content', summary: row }],
      hasMore: false,
    }) as never)
    await manager.search('body', signal, 'content')
    expect(remote.session.search).toHaveBeenLastCalledWith({ query: 'body', scope: 'content' }, signal)
    expect(remote.session.list).not.toHaveBeenCalled()
  })

  it('reset workspace windows on reconnect so open Workspaces refetch', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockResolvedValue(ok({ items: [summary(S1, 100) as never] } as never))
    await manager.loadWorkspace(quiet)
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]?.phase).toBe('ready')
    manager.handleConnected()
    await Promise.resolve()
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toBeUndefined()
  })
})
