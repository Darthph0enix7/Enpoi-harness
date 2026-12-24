/**
 * Workspace-scoped `session.list`: one Workspace's newest root Sessions page
 * independently of every other Workspace and of subagent rows, with the same
 * global window and cwd aggregate preserved for callers that omit the new
 * request fields.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { createSessionTestRemote, type TestSessionRemote } from './test-remote.ts'

interface SeedWorkspace {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: string[]
}

async function harness(workspaces: SeedWorkspace[], pageSize = 50): Promise<{ ctx: Context; remote: TestSessionRemote }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  const registry = {
    get: (id: string) => {
      const found = workspaces.find(workspace => workspace.id === id)
      return found === undefined
        ? undefined
        : { id: found.id, path: found.path, title: found.title, sessionIds: found.sessionIds }
    },
    list: () => workspaces.map(workspace => ({
      id: workspace.id, path: workspace.path, title: workspace.title, sessionIds: workspace.sessionIds,
    })),
    archivedSessionIds: [],
  }
  ctx.provide('workspaceRegistry', registry as never)
  return {
    ctx,
    remote: await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
      listPageSize: pageSize,
    }),
  }
}

function seed(
  ctx: Context,
  id: string,
  createdAt: number,
  cwd: string,
  extra: { readonly origin?: 'subagent'; readonly parentSession?: string } = {},
): void {
  ctx.sessions.create(id as never, {
    meta: {
      createdAt,
      cwd,
      ...(extra.origin === undefined ? {} : { origin: extra.origin }),
      ...(extra.parentSession === undefined ? {} : { parentSession: extra.parentSession as never }),
    },
  })
}

describe('session.list workspace scope', () => {
  it('pages one Workspace newest-first regardless of newer sessions elsewhere', async () => {
    const { ctx, remote } = await harness([
      { id: 'ws-busy', path: '/proj/busy', title: 'Busy', sessionIds: ['busy-5', 'busy-4', 'busy-3', 'busy-2', 'busy-1'] },
      { id: 'ws-quiet', path: '/proj/quiet', title: 'Quiet', sessionIds: ['quiet-1', 'quiet-2', 'quiet-3', 'quiet-4'] },
    ])
    for (let index = 1; index <= 5; index++) seed(ctx, `busy-${index}`, 1000 + index, '/proj/busy')
    for (let index = 1; index <= 4; index++) seed(ctx, `quiet-${index}`, 10 + index, '/proj/quiet')

    // The legacy global window stays newest-first across every Workspace.
    const global = await remote.list({ limit: 2 })
    if (!global.ok) throw new Error('global list failed')
    expect(global.value.items.map(item => item.sessionId)).toEqual(['busy-5', 'busy-4'])

    const first = await remote.list({
      workspaceId: 'ws-quiet' as WorkspaceId,
      rootsOnly: true,
      limit: 2,
    })
    if (!first.ok) throw new Error('quiet first page failed')
    expect(first.value.items.map(item => item.sessionId)).toEqual(['quiet-4', 'quiet-3'])
    expect(first.value.nextCursor).toMatch(/^w:/u)
    expect(first.value.cwdCounts).toEqual({ '/proj/busy': 5, '/proj/quiet': 4 })

    const nextCursor = first.value.nextCursor as string
    const second = await remote.list({
      workspaceId: 'ws-quiet' as WorkspaceId,
      rootsOnly: true,
      limit: 2,
      cursor: nextCursor,
    })
    if (!second.ok) throw new Error('quiet second page failed')
    expect(second.value.items.map(item => item.sessionId)).toEqual(['quiet-2', 'quiet-1'])
    expect(second.value.nextCursor).toBeUndefined()
  })

  it('skips hundreds of newer subagent rows between root Sessions', async () => {
    const roots = Array.from({ length: 6 }, (_, index) => `root-${index + 1}`)
    const sessionIds = [
      ...Array.from({ length: 300 }, (_, index) => `child-${index + 1}`),
      ...roots,
    ]
    const { ctx, remote } = await harness([
      { id: 'ws-adam', path: '/proj/adam', title: 'Adam', sessionIds },
    ])
    for (let index = 1; index <= 6; index++) seed(ctx, `root-${index}`, index * 10, '/proj/adam')
    for (let index = 1; index <= 300; index++) {
      seed(ctx, `child-${index}`, 1000 + index, '/proj/adam', { origin: 'subagent', parentSession: 'root-1' })
    }

    const first = await remote.list({ workspaceId: 'ws-adam' as WorkspaceId, rootsOnly: true, limit: 2 })
    if (!first.ok) throw new Error('adam first page failed')
    expect(first.value.items.map(item => item.sessionId)).toEqual(['root-6', 'root-5'])
    expect(first.value.nextCursor).toMatch(/^w:/u)

    const second = await remote.list({
      workspaceId: 'ws-adam' as WorkspaceId,
      rootsOnly: true,
      limit: 2,
      ...(first.value.nextCursor === undefined ? {} : { cursor: first.value.nextCursor }),
    })
    if (!second.ok) throw new Error('adam second page failed')
    expect(second.value.items.map(item => item.sessionId)).toEqual(['root-4', 'root-3'])

    // The unscoped call still carries the subagent rows newer than the roots.
    const legacy = await remote.list({ limit: 2 })
    if (!legacy.ok) throw new Error('legacy list failed')
    expect(legacy.value.items.every(item => item.origin === 'subagent')).toBe(true)
  })

  it('ends cleanly when a registered member no longer exists on disk', async () => {
    const { ctx, remote } = await harness([
      { id: 'ws-phantom', path: '/proj/phantom', title: 'Phantom', sessionIds: ['real-1', 'ghost-1', 'ghost-2'] },
    ])
    seed(ctx, 'real-1', 10, '/proj/phantom')

    const page = await remote.list({
      workspaceId: 'ws-phantom' as WorkspaceId,
      rootsOnly: true,
      limit: 50,
    })
    if (!page.ok) throw new Error('phantom workspace list failed')
    expect(page.value.items.map(item => item.sessionId)).toEqual(['real-1'])
    expect(page.value.nextCursor).toBeUndefined()
  })

  it('serves two Workspace scopes independently and filters by the same access rules', async () => {
    const { ctx, remote } = await harness([
      { id: 'ws-a', path: '/proj/a', title: 'A', sessionIds: ['a-1', 'a-2'] },
      { id: 'ws-b', path: '/proj/b', title: 'B', sessionIds: ['b-1'] },
    ])
    seed(ctx, 'a-2', 21, '/proj/a')
    seed(ctx, 'a-1', 20, '/proj/a')
    seed(ctx, 'b-1', 10, '/proj/b')
    const a = await remote.list({ workspaceId: 'ws-a' as WorkspaceId, rootsOnly: true })
    const b = await remote.list({ workspaceId: 'ws-b' as WorkspaceId, rootsOnly: true })
    if (!a.ok || !b.ok) throw new Error('scoped list failed')
    expect(a.value.items.map(item => item.sessionId)).toEqual(['a-2', 'a-1'])
    expect(b.value.items.map(item => item.sessionId)).toEqual(['b-1'])
  })

  it('rejects an unknown workspace scope with an empty page, not an error loop', async () => {
    const { ctx, remote } = await harness([])
    seed(ctx, 'any-1', 1, '/proj/any')
    const page = await remote.list({ workspaceId: 'ws-missing' as WorkspaceId, rootsOnly: true })
    if (!page.ok) throw new Error('unknown workspace list failed')
    expect(page.value.items).toEqual([])
    expect(page.value.nextCursor).toBeUndefined()
  })
})
