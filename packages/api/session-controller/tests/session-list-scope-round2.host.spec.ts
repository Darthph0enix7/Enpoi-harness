/**
 * Round-2 scoped `session.list`: Ungrouped windows, Host-side archive/blank
 * filtering before pagination, exact totals, and a stable scoped cursor when
 * the catalog mutates between page pulls.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { createSessionTestRemote, testSessionPersistence, type TestSessionRemote } from './test-remote.ts'

interface SeedWorkspace {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: string[]
}

interface SeedSession {
  readonly id: string
  readonly cwd: string
  readonly createdAt: number
  readonly lastPromptAt?: number
  readonly blank?: boolean
  readonly origin?: 'subagent'
  readonly parentSession?: string
}

async function harness(
  workspaces: SeedWorkspace[],
  seeds: SeedSession[],
  archived: string[] = [],
  pageSize = 50,
): Promise<{
  ctx: Context
  remote: TestSessionRemote
  setArchived: (ids: string[]) => void
  update: (id: string, patch: Partial<SeedSession>) => void
  remove: (id: string) => void
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  const byId = new Map(seeds.map(seed => [seed.id, { ...seed }]))
  let archivedIds = [...archived]
  const registry = {
    get: (id: string) => workspaces.find(workspace => workspace.id === id),
    list: () => workspaces.map(workspace => ({
      id: workspace.id, path: workspace.path, title: workspace.title, sessionIds: workspace.sessionIds,
    })),
    get archivedSessionIds() { return archivedIds },
  }
  ctx.provide('workspaceRegistry', registry as never)
  ctx.provide('sessionPersistence', testSessionPersistence(ctx, {
    list: async () => [...byId.values()].map(seed => ({
      version: SESSION_FORMAT_VERSION,
      id: seed.id as SessionId,
      createdAt: seed.createdAt,
      isSeeded: false,
      cwd: seed.cwd,
      ...(seed.origin === undefined ? {} : { origin: seed.origin }),
      ...(seed.parentSession === undefined ? {} : { parentSession: seed.parentSession as SessionId }),
    })),
  }) as never)
  ctx.provide('sessionProjectionCache', {
    cachedSnapshot: (meta: { id: string; isSeeded?: boolean }, keys?: readonly string[]) => {
      const seed = byId.get(meta.id)
      if (seed === undefined) return undefined
      const values: Record<string, unknown> = {}
      if (keys === undefined || keys.includes('title')) values.title = `Title ${seed.id}`
      if (keys === undefined || keys.includes('sessionListMetadata')) {
        values.sessionListMetadata = { blank: seed.blank ?? false, lastPromptAt: seed.lastPromptAt ?? seed.createdAt }
      }
      return { asOfSeq: SessionSeq(1), values }
    },
    cachedPredecessorTitle: () => undefined,
  } as never)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
    cwd: '/tmp',
    listPageSize: pageSize,
  })
  return {
    ctx,
    remote,
    setArchived: (ids) => { archivedIds = [...ids] },
    update: (id, patch) => {
      const current = byId.get(id)
      if (current !== undefined) byId.set(id, { ...current, ...patch })
    },
    remove: (id) => { byId.delete(id) },
  }
}

const seedSession = (
  id: string,
  updatedAt: number,
  cwd: string,
  extra: Partial<SeedSession> = {},
): SeedSession => ({ id, cwd, createdAt: updatedAt, lastPromptAt: updatedAt, ...extra })

describe('session.list Ungrouped scope', () => {
  it('pages only unaccounted root Sessions from unregistered folders, skipping busy Workspace and subagent rows', async () => {
    const busyIds = Array.from({ length: 60 }, (_, index) => `busy-${index + 1}`)
    const seeds: SeedSession[] = [
      ...busyIds.map((id, index) => seedSession(id, 10_000 + index, '/proj/busy')),
      ...Array.from({ length: 100 }, (_, index) =>
        seedSession(`busy-child-${index + 1}`, 20_000 + index, '/proj/busy', { origin: 'subagent', parentSession: 'busy-60' })),
      seedSession('stray-busy-root', 9000, '/proj/busy'),
      seedSession('adam-1', 5000, '/proj/adam'),
      seedSession('loose-child', 9500, '/unreg/alpha', { origin: 'subagent', parentSession: 'loose-a-1' }),
      seedSession('loose-a-1', 8000, '/unreg/alpha'),
      seedSession('loose-b-1', 7500, '/unreg/beta'),
      seedSession('loose-a-2', 7000, '/unreg/alpha'),
    ]
    const { remote } = await harness([
      { id: 'ws-busy', path: '/proj/busy', title: 'Busy', sessionIds: busyIds },
      { id: 'ws-adam', path: '/proj/adam', title: 'Adam', sessionIds: ['adam-1'] },
    ], seeds)

    const first = await remote.list({ ungrouped: true, rootsOnly: true, nonBlank: true, archived: 'exclude', limit: 2 })
    if (!first.ok) throw new Error('ungrouped first page failed')
    expect(first.value.items.map(item => item.sessionId)).toEqual(['loose-a-1', 'loose-b-1'])
    expect(first.value.total).toBe(3)
    expect(first.value.nextCursor).toBeDefined()

    const second = await remote.list({
      ungrouped: true,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude',
      limit: 2,
      ...(first.value.nextCursor === undefined ? {} : { cursor: first.value.nextCursor }),
    })
    if (!second.ok) throw new Error('ungrouped second page failed')
    expect(second.value.items.map(item => item.sessionId)).toEqual(['loose-a-2'])
    expect(second.value.total).toBe(3)
    expect(second.value.nextCursor).toBeUndefined()
  })

  it('serves the Other window when no Workspace is registered', async () => {
    const seeds = [
      seedSession('mixed-a', 300, '/unreg/a'),
      seedSession('mixed-b', 200, '/unreg/b'),
      seedSession('mixed-c', 100, '/unreg/c'),
    ]
    const { remote } = await harness([], seeds)
    const page = await remote.list({ ungrouped: true, rootsOnly: true, nonBlank: true, archived: 'exclude', limit: 2 })
    if (!page.ok) throw new Error('no-workspace ungrouped list failed')
    expect(page.value.items.map(item => item.sessionId)).toEqual(['mixed-a', 'mixed-b'])
    expect(page.value.total).toBe(3)
  })
})

describe('session.list Host-side archive and blank filters', () => {
  it('pages past archived newest rows under the default filter', async () => {
    const ids = Array.from({ length: 80 }, (_, index) => `r-${index + 1}`)
    const seeds = ids.map((id, index) => seedSession(id, (index + 1) * 100, '/proj/arch'))
    const archived = ids.slice(30) // r-31 .. r-80: the newest 50 roots
    const { remote } = await harness([
      { id: 'ws-arch', path: '/proj/arch', title: 'Arch', sessionIds: ids },
    ], seeds, archived)

    const first = await remote.list({
      workspaceId: 'ws-arch' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude',
      limit: 20,
    })
    if (!first.ok) throw new Error('exclude page failed')
    expect(first.value.items).toHaveLength(20)
    expect(first.value.items[0]?.sessionId).toBe('r-30')
    expect(first.value.items.at(-1)?.sessionId).toBe('r-11')
    expect(first.value.total).toBe(30)
    expect(first.value.nextCursor).toBeDefined()

    const second = await remote.list({
      workspaceId: 'ws-arch' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude',
      limit: 20,
      ...(first.value.nextCursor === undefined ? {} : { cursor: first.value.nextCursor }),
    })
    if (!second.ok) throw new Error('exclude second page failed')
    expect(second.value.items.map(item => item.sessionId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `r-${10 - index}`),
    )
    expect(second.value.nextCursor).toBeUndefined()
  })

  it('returns older archived rows under archived-only without walking unarchived newer rows', async () => {
    const fresh = Array.from({ length: 60 }, (_, index) => `u-${index + 1}`)
    const old = Array.from({ length: 20 }, (_, index) => `a-${index + 1}`)
    const seeds = [
      ...fresh.map((id, index) => seedSession(id, 5000 + index, '/proj/only')),
      ...old.map((id, index) => seedSession(id, 100 + index, '/proj/only')),
    ]
    const { remote } = await harness([
      { id: 'ws-only', path: '/proj/only', title: 'Only', sessionIds: [...fresh, ...old] },
    ], seeds, old)

    const page = await remote.list({
      workspaceId: 'ws-only' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'only',
      limit: 10,
    })
    if (!page.ok) throw new Error('archived-only page failed')
    expect(page.value.items.map(item => item.sessionId)).toEqual(
      old.slice().reverse().slice(0, 10),
    )
    expect(page.value.total).toBe(20)
  })

  it('skips newest blank rows before pagination so real rows fill the page', async () => {
    const blanks = Array.from({ length: 60 }, (_, index) => `blank-${index + 1}`)
    const real = Array.from({ length: 5 }, (_, index) => `real-${index + 1}`)
    const seeds = [
      ...blanks.map((id, index) => seedSession(id, 5000 + index, '/proj/blank', { blank: true })),
      ...real.map((id, index) => seedSession(id, 100 + index, '/proj/blank', { blank: false })),
    ]
    const { remote } = await harness([
      { id: 'ws-blank', path: '/proj/blank', title: 'Blank', sessionIds: [...blanks, ...real] },
    ], seeds)

    const page = await remote.list({
      workspaceId: 'ws-blank' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude',
      limit: 10,
    })
    if (!page.ok) throw new Error('blank filter page failed')
    expect(page.value.items.map(item => item.sessionId)).toEqual(real.slice().reverse())
    expect(page.value.total).toBe(5)
    expect(page.value.nextCursor).toBeUndefined()
  })
})

describe('session.list scoped totals and stable cursors', () => {
  it('reports an exact total that ignores missing files and archived-only empty Workspaces', async () => {
    const { remote, setArchived } = await harness([
      { id: 'ws-empty', path: '/proj/empty', title: 'Empty', sessionIds: ['missing-1', 'missing-2', 'archived-1'] },
      { id: 'ws-ghost', path: '/proj/ghost', title: 'Ghost', sessionIds: ['real-1', 'ghost-1', 'ghost-2'] },
    ], [
      seedSession('archived-1', 100, '/proj/empty'),
      seedSession('real-1', 50, '/proj/ghost'),
    ], ['archived-1'])

    const empty = await remote.list({
      workspaceId: 'ws-empty' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude',
    })
    if (!empty.ok) throw new Error('empty workspace list failed')
    expect(empty.value.items).toEqual([])
    expect(empty.value.total).toBe(0)
    expect(empty.value.nextCursor).toBeUndefined()

    const ghost = await remote.list({
      workspaceId: 'ws-ghost' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude',
    })
    if (!ghost.ok) throw new Error('ghost workspace list failed')
    expect(ghost.value.items.map(item => item.sessionId)).toEqual(['real-1'])
    expect(ghost.value.total).toBe(1)

    setArchived(['archived-1', 'real-1'])
    const archivedOnly = await remote.list({
      workspaceId: 'ws-empty' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'only',
    })
    if (!archivedOnly.ok) throw new Error('archived-only empty list failed')
    expect(archivedOnly.value.items.map(item => item.sessionId)).toEqual(['archived-1'])
    expect(archivedOnly.value.total).toBe(1)
  })

  it('does not skip rows when a loaded or unloaded Session is updated, archived, or removed between pages', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `k-${index + 1}`)
    const seeds = ids.map((id, index) => seedSession(id, (index + 1) * 100, '/proj/stable'))
    const { ctx, remote, update, remove, setArchived } = await harness([
      { id: 'ws-stable', path: '/proj/stable', title: 'Stable', sessionIds: ids },
    ], seeds)

    const scope = {
      workspaceId: 'ws-stable' as WorkspaceId,
      rootsOnly: true,
      nonBlank: true,
      archived: 'exclude' as const,
    }
    const p1 = await remote.list({ ...scope, limit: 3 })
    if (!p1.ok) throw new Error('stable p1 failed')
    expect(p1.value.items.map(item => item.sessionId)).toEqual(['k-10', 'k-9', 'k-8'])
    expect(p1.value.total).toBe(10)
    const cursor = p1.value.nextCursor
    if (cursor === undefined) throw new Error('stable p1 had no cursor')

    // Mutate between pages: archive a loaded row, update another loaded row,
    // update an unloaded row above the remaining tail, and remove an unloaded row.
    setArchived(['k-10'])
    update('k-9', { lastPromptAt: 2500 })
    update('k-5', { lastPromptAt: 9000 })
    remove('k-4')
    // Invalidate the short ordered-catalog cache the same way a live lifecycle event does.
    ctx.sessions.create('cache-buster' as never, { meta: { createdAt: 1 } })

    const p2 = await remote.list({ ...scope, limit: 3, cursor })
    if (!p2.ok) throw new Error('stable p2 failed')
    expect(p2.value.items.map(item => item.sessionId)).toEqual(['k-7', 'k-6', 'k-5'])
    expect(p2.value.nextCursor).toBeDefined()

    const p3 = await remote.list({ ...scope, limit: 3, ...(p2.value.nextCursor === undefined ? {} : { cursor: p2.value.nextCursor }) })
    if (!p3.ok) throw new Error('stable p3 failed')
    // k-4 was removed but its snapshot slot is retained, so only k-4 disappears.
    expect(p3.value.items.map(item => item.sessionId)).toEqual(['k-3', 'k-2'])
    expect(p3.value.nextCursor).toBeDefined()

    const p4 = await remote.list({ ...scope, limit: 3, ...(p3.value.nextCursor === undefined ? {} : { cursor: p3.value.nextCursor }) })
    if (!p4.ok) throw new Error('stable p4 failed')
    expect(p4.value.items.map(item => item.sessionId)).toEqual(['k-1'])
    expect(p4.value.nextCursor).toBeUndefined()
  })
})
