/** Cold follow openings use a trusted suffix and fall back to the full observation when needed. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import { titleProjectionDefinition } from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { SessionHistoryController } from '../src/history.ts'
import type { SessionFollowFrame, SessionFollowRequest } from '../src/types.ts'
import { generationLogPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { tailCachePath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/tail-cache.ts'

class TestQuery extends SessionQueryEngine {
  initialize(): Promise<void> { return this[Service.init]() }
  override searchSessions(): Promise<never> { return Promise.reject(new Error('no search')) }
  override searchEvents(): Promise<never> { return Promise.reject(new Error('no search')) }
}

const contexts: Context[] = []
const roots: string[] = []
let previousHome: string | undefined
let previousCache: string | undefined
let home: string

beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  previousCache = process.env.DSH_PROFILE_CACHE
  home = await mkdtemp(join(tmpdir(), 'dsh-follow-tail-home-'))
  process.env.DSH_HOME = home
  delete process.env.DSH_PROFILE_CACHE
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousCache === undefined) delete process.env.DSH_PROFILE_CACHE
  else process.env.DSH_PROFILE_CACHE = previousCache
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  await rm(home, { recursive: true, force: true })
})

async function freshRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function mount(root: string, storageRoot: string, tailEvents = 12): Promise<{
  ctx: Context
  history: SessionHistoryController
}> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.sessionProjections.register(titleProjectionDefinition)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: storageRoot })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  await new TestQuery(ctx).initialize()
  const history = new SessionHistoryController(ctx, () => {}, undefined, undefined, tailEvents)
  return { ctx, history }
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function storedSession(root: string, storageRoot: string, turns = 10): Promise<{
  id: SessionId
  path: string
}> {
  const id = brandString<SessionId>('follow-tail')
  const { ctx } = await mount(root, storageRoot)
  const session = ctx.sessions.create(id, { meta: { cwd: '/workspace' } })
  const handle = await ctx.sessionPersistence.create(session.header)
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    session.append('user/message', user(`hello ${turn}`), { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    await ctx.sessions.flush(session)
  }
  await handle.close()
  await ctx.fiber.dispose()
  contexts.splice(contexts.indexOf(ctx), 1)
  return { id, path: generationLogPath(root, '/workspace', id, SESSION_FORMAT_VERSION, 'zstd') }
}

async function opening(
  history: SessionHistoryController,
  request: SessionFollowRequest,
): Promise<Extract<SessionFollowFrame, { type: 'snapshot' }>> {
  const abort = new AbortController()
  const iterator = history.follow(request, abort.signal)[Symbol.asyncIterator]()
  const first = await iterator.next()
  abort.abort()
  await iterator.return?.()
  if (first.done || first.value.type !== 'snapshot') throw new Error('follow did not open with a snapshot')
  return first.value
}

describe('cold follow suffix openings', () => {
  it('serves the same snapshot from the trusted suffix as from the full observation', async () => {
    const root = await freshRoot('dsh-follow-root-')
    const storageRoot = await freshRoot('dsh-follow-storage-')
    const stored = await storedSession(root, storageRoot)
    const request: SessionFollowRequest = {
      address: { kind: 'session', sessionId: stored.id },
      maxMessages: 2,
    }
    // Warm the witness and the cached revert fold with one full opening.
    const warm = await mount(root, storageRoot)
    const full = await opening(warm.history, request)
    await warm.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(warm.ctx), 1)

    const cold = await mount(root, storageRoot)
    const observeTail = vi.spyOn(cold.ctx.sessionQuery, 'observeSessionTail')
    const observeFull = vi.spyOn(cold.ctx.sessionQuery, 'observeSession')
    const tail = await opening(cold.history, request)
    expect(observeTail).toHaveBeenCalledTimes(1)
    expect(observeFull).not.toHaveBeenCalled()
    expect(tail.cursor).toBe(full.cursor)
    expect(tail.records).toEqual(full.records)
    expect(tail.hasMore).toBe(full.hasMore)
    expect(tail.revert).toEqual(full.revert)
    expect(tail.projections).toEqual(full.projections)
    expect(tail.header).toEqual(full.header)
  })

  it('falls back to the full observation when the suffix cannot satisfy the page window', async () => {
    const root = await freshRoot('dsh-follow-root-')
    const storageRoot = await freshRoot('dsh-follow-storage-')
    const stored = await storedSession(root, storageRoot)
    const request: SessionFollowRequest = {
      address: { kind: 'session', sessionId: stored.id },
      maxMessages: 50,
    }
    const warm = await mount(root, storageRoot)
    const full = await opening(warm.history, request)
    await warm.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(warm.ctx), 1)

    // A suffix of 3 events cannot cover all 10 user messages.
    const cold = await mount(root, storageRoot, 3)
    const observeTail = vi.spyOn(cold.ctx.sessionQuery, 'observeSessionTail')
    const observeFull = vi.spyOn(cold.ctx.sessionQuery, 'observeSession')
    const snapshot = await opening(cold.history, request)
    expect(observeTail).toHaveBeenCalledTimes(1)
    expect(observeFull).toHaveBeenCalledTimes(1)
    expect(snapshot.records).toEqual(full.records)
    expect(snapshot.cursor).toBe(full.cursor)
  })

  it('falls back to the full observation when the witness is stale', async () => {
    const root = await freshRoot('dsh-follow-root-')
    const storageRoot = await freshRoot('dsh-follow-storage-')
    const stored = await storedSession(root, storageRoot)
    const request: SessionFollowRequest = {
      address: { kind: 'session', sessionId: stored.id },
      maxMessages: 2,
    }
    const warm = await mount(root, storageRoot)
    const full = await opening(warm.history, request)
    await warm.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(warm.ctx), 1)
    await writeFile(tailCachePath(stored.path)!, '{broken')

    const cold = await mount(root, storageRoot)
    const observeTail = vi.spyOn(cold.ctx.sessionQuery, 'observeSessionTail')
    const observeFull = vi.spyOn(cold.ctx.sessionQuery, 'observeSession')
    const snapshot = await opening(cold.history, request)
    expect(observeTail).toHaveBeenCalledTimes(1)
    expect(observeFull).toHaveBeenCalledTimes(1)
    expect(snapshot.records).toEqual(full.records)
    expect(snapshot.cursor).toBe(full.cursor)
  })

  it('includes an event appended after the witness in the suffix opening', async () => {
    const root = await freshRoot('dsh-follow-root-')
    const storageRoot = await freshRoot('dsh-follow-storage-')
    const stored = await storedSession(root, storageRoot)
    const request: SessionFollowRequest = {
      address: { kind: 'session', sessionId: stored.id },
      maxMessages: 2,
    }
    const warm = await mount(root, storageRoot)
    await opening(warm.history, request)
    await warm.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(warm.ctx), 1)

    // Append one more turn after the witness was written.
    const writerCtx = await mount(root, storageRoot)
    const writer = await writerCtx.ctx.sessionPersistence.open(stored.id, 'write')
    const loaded = await writer.read()
    const next = loaded.events.length
    const appended = [
      { type: 'turn/start', seq: next, time: Date.now(), data: { turn: 99 } },
      { type: 'turn/end', seq: next + 1, time: Date.now(), data: { turn: 99, reason: { kind: 'completed' } } },
    ] as unknown as Parameters<typeof writer.append>[0]
    await writer.append(appended)
    await writer.close()
    await writerCtx.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(writerCtx.ctx), 1)

    const cold = await mount(root, storageRoot)
    const observeTail = vi.spyOn(cold.ctx.sessionQuery, 'observeSessionTail')
    const snapshot = await opening(cold.history, request)
    expect(observeTail).toHaveBeenCalledTimes(1)
    expect(snapshot.cursor).toBe(next + 1)
  })
})
