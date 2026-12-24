/**
 * Round-2 client scoped windows: Ungrouped windows, archive/blank request
 * options with filter switching, automatic transient retry, reconnect fences,
 * and adopting an unloaded search summary when its result opens.
 */

import { describe, expect, onTestFinished, vi } from 'vitest'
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
const API_ROSTER = webApp.closure(['@deepseek-ai/dsh-api-gateway'])
const it = createClientTest({ roster: API_ROSTER })

function summary(sessionId: SessionId, updatedAt: number, extra: Record<string, unknown> = {}) {
  return { agentAvailable: true, sessionId, updatedAt, running: false, blank: false, ...extra }
}

function makeManager(mock: RemoteMock, remote: unknown): SessionManager {
  mock.load(sessionWorld)
  return new SessionManager(remote as SessionRemotes)
}

describe('SessionManager Ungrouped and scoped-window options', () => {
  it('loads the Ungrouped window under the Other group key with archive and blank filters', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockResolvedValueOnce(ok({
      items: [summary(S2, 200), summary(S1, 100)],
      total: 31,
    }))

    await manager.loadUngrouped?.({ archived: 'exclude', nonBlank: true })
    expect(remote.session.list).toHaveBeenCalledWith({
      ungrouped: true,
      rootsOnly: true,
      archived: 'exclude',
      nonBlank: true,
    })
    const snapshot = manager.getListSnapshot()
    expect(snapshot.items.map(item => item.sessionId)).toEqual([S2, S1])
    expect(snapshot.workspaceWindows?.['']).toMatchObject({
      phase: 'ready',
      hasMore: false,
      total: 31,
      archived: 'exclude',
      nonBlank: true,
    })
  })

  it('restarts a window without the old cursor when the archive filter changes and ignores the old response', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockResolvedValueOnce(ok({ items: [summary(S1, 200)], nextCursor: 'c1', total: 5 }))
    await manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])

    const gate = Promise.withResolvers<Awaited<ReturnType<typeof remote.session.list>>>()
    remote.session.list.mockReturnValueOnce(gate.promise)
    const oldFilter = manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    expect(remote.session.list).toHaveBeenLastCalledWith({
      workspaceId: quiet,
      rootsOnly: true,
      archived: 'exclude',
      nonBlank: true,
      cursor: 'c1',
    })
    remote.session.list.mockResolvedValueOnce(ok({ items: [summary(S3, 150)], total: 1 }))
    const newFilter = manager.loadWorkspace(quiet, { archived: 'only', nonBlank: true })
    expect(remote.session.list).toHaveBeenLastCalledWith({
      workspaceId: quiet,
      rootsOnly: true,
      archived: 'only',
      nonBlank: true,
    })

    gate.resolve(ok({ items: [summary(S2, 180)], nextCursor: 'old', total: 99 }))
    await Promise.all([oldFilter, newFilter])
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1, S3])
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({
      phase: 'ready',
      hasMore: false,
      total: 1,
      archived: 'only',
      nonBlank: true,
    })
  })
})

describe('SessionManager scoped window retry', () => {
  it('retries a transient scoped-window failure automatically with the shared backoff', async ({ mock, remote }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    const failure = new RemoteError('gateway/internal', 'temporary outage', {})
    remote.session.list
      .mockResolvedValueOnce(err(failure))
      .mockResolvedValueOnce(ok({ items: [summary(S1, 100)], total: 1 }))

    await manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({
      phase: 'error',
      error: { code: 'gateway/internal' },
    })
    expect(remote.session.list).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(499)
    expect(remote.session.list).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await Promise.resolve()
    await Promise.resolve()
    expect(remote.session.list).toHaveBeenCalledTimes(2)
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'ready', total: 1 })
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])
  })

  it('does not auto-retry a terminal failure', async ({ mock, remote }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockResolvedValueOnce(err(new RemoteError('gateway/bad-request', 'bad page', {})))

    await manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    await vi.advanceTimersByTimeAsync(2000)
    expect(remote.session.list).toHaveBeenCalledTimes(1)
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({
      phase: 'error',
      error: { code: 'gateway/bad-request' },
    })
  })
})

describe('SessionManager scoped window reconnect', () => {
  it('keeps existing rows across reconnect and rejects an in-flight pre-reconnect response', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    remote.session.list.mockResolvedValueOnce(ok({ items: [summary(S1, 300)], nextCursor: 'c1', total: 2 }))
    await manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])

    const oldGate = Promise.withResolvers<Awaited<ReturnType<typeof remote.session.list>>>()
    remote.session.list.mockReturnValueOnce(oldGate.promise)
    const oldLoad = manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    const refreshGate = Promise.withResolvers<Awaited<ReturnType<typeof remote.session.list>>>()
    const newGate = Promise.withResolvers<Awaited<ReturnType<typeof remote.session.list>>>()
    remote.session.list.mockReturnValueOnce(refreshGate.promise)
    remote.session.list.mockReturnValueOnce(newGate.promise)
    manager.handleConnected()
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toBeUndefined()
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])

    const newLoad = manager.loadWorkspace(quiet, { archived: 'exclude', nonBlank: true })
    expect(remote.session.list).toHaveBeenLastCalledWith({
      workspaceId: quiet,
      rootsOnly: true,
      archived: 'exclude',
      nonBlank: true,
    })
    oldGate.resolve(ok({ items: [summary(S2, 250)], total: 77 }))
    await oldLoad
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1])
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'loading' })

    refreshGate.resolve(ok({ items: [summary(S1, 300)], nextCursor: 'r1', total: 2 }))
    newGate.resolve(ok({ items: [summary(S3, 200)], total: 1 }))
    await newLoad
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1, S3])
    expect(manager.getListSnapshot().workspaceWindows?.[quiet]).toMatchObject({ phase: 'ready', total: 1 })
  })
})

describe('SessionManager overlapping list refresh', () => {
  it('keeps rows a scoped window loaded while a full refresh was in flight', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    let release!: (value: unknown) => void
    const gate = new Promise((resolve) => { release = resolve })
    remote.session.list.mockImplementation(((request: { workspaceId?: WorkspaceId }) => request.workspaceId === undefined
      ? gate
      : Promise.resolve(ok({ items: [summary(S2, 50)], total: 1 }))) as never)
    const refresh = manager.refreshList()
    await manager.loadWorkspace(quiet)
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toContain(S2)
    release(ok({ items: [summary(S1, 300)], nextCursor: '1' }))
    await refresh
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1, S2])
  })

  it('does not bring back a scoped row removed before the full refresh lands', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    let release!: (value: unknown) => void
    const gate = new Promise((resolve) => { release = resolve })
    remote.session.list.mockImplementation(((request: { workspaceId?: WorkspaceId }) => request.workspaceId === undefined
      ? gate
      : Promise.resolve(ok({ items: [summary(S2, 50), summary(S3, 40)], total: 2 }))) as never)
    const refresh = manager.refreshList()
    await manager.loadWorkspace(quiet)
    manager.handleSessionRemoved(S2)
    release(ok({ items: [summary(S1, 300)], nextCursor: '1' }))
    await refresh
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).toEqual([S1, S3])
  })
})

describe('SessionManager search result opening', () => {
  it('adopts the Host row summary when an unloaded search result is targeted', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    const row = {
      sessionId: S2,
      updatedAt: 150,
      running: false,
      blank: false,
      agentAvailable: false,
      workspaceId: 'ws' as WorkspaceId,
      workspaceTitle: 'WS',
      cwd: '/projects/ws',
      projections: { kind: 'cached' as const, asOfSeq: -1, values: { title: 'Unloaded title' } },
    }
    remote.session.search.mockResolvedValueOnce(ok({
      items: [{ sessionId: S2, snippet: '', match: 'metadata', summary: row }],
      hasMore: false,
    }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    await manager.search('unloaded', new AbortController().signal, 'metadata')
    expect(manager.getListSnapshot().items.map(item => item.sessionId)).not.toContain(S2)

    expect(() => manager.resolveTarget(S2)).not.toThrow()
    const found = manager.getListSnapshot().items.find(item => item.sessionId === S2)
    expect(found).toMatchObject({ title: 'Unloaded title', cwd: '/projects/ws' })
  })

  it('keeps hits from both halves of one query openable and drops them for the next query', async ({ mock, remote }) => {
    const manager = makeManager(mock, remote)
    onTestFinished(() => manager.dispose())
    const hit = (sessionId: SessionId, match: 'metadata' | 'content') => ({
      sessionId, snippet: '', match, summary: summary(sessionId, 150),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const signal = new AbortController().signal
    remote.session.search.mockResolvedValueOnce(ok({ items: [hit(S1, 'metadata'), hit(S3, 'metadata')], hasMore: false }))
    await manager.search('first', signal, 'metadata')
    remote.session.search.mockResolvedValueOnce(ok({ items: [hit(S2, 'content')], hasMore: false }))
    await manager.search('first', signal, 'content')

    expect(() => manager.resolveTarget(S1)).not.toThrow()
    expect(() => manager.resolveTarget(S2)).not.toThrow()

    // A superseded request that settles late must not replace the live query's hits.
    remote.session.search.mockResolvedValueOnce(ok({ items: [], hasMore: false }))
    await manager.search('second', signal, 'metadata')
    expect(() => manager.resolveTarget(S3)).toThrow(/unknown session/)
  })
})
