/** Trusted suffix reads: witness validation, stale/torn fallback, and appends after the witness. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generationLogPath } from '../src/format.ts'
import { scanZstdFrames } from '../src/zstd.ts'
import { tailCachePath } from '../src/tail-cache.ts'

const roots: string[] = []
const contexts: Context[] = []
let previousHome: string | undefined
let previousCache: string | undefined
let home: string

beforeEach(async () => {
  previousHome = process.env.DSH_HOME
  previousCache = process.env.DSH_PROFILE_CACHE
  home = await mkdtemp(join(tmpdir(), 'dsh-tail-home-'))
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

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tail-root-'))
  roots.push(root)
  return root
}

async function mount(root: string): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
  return ctx
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function readTail(ctx: Context, id: SessionId, maxEvents: number) {
  if (ctx.sessionPersistence.readTail === undefined) throw new Error('readTail is not implemented')
  return ctx.sessionPersistence.readTail(id, { maxEvents })
}

async function storedLog(turns = 4): Promise<{
  root: string
  id: SessionId
  path: string
  events: readonly SessionEvent[]
}> {
  const root = await freshRoot()
  const id = brandString<SessionId>('tail-read')
  const ctx = await mount(root)
  const session = ctx.sessions.create(id)
  const handle = await ctx.sessionPersistence.create(session.header)
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    session.append('user/message', user(`hello ${turn}`), { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    await ctx.sessions.flush(session)
  }
  const events = session.snapshotEvents()
  await handle.close()
  await ctx.fiber.dispose()
  const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, 'zstd')
  return { root, id, path, events }
}

describe('trusted tail reads', () => {
  it('returns the same suffix as a full read after the witness is written', async () => {
    const stored = await storedLog()
    const ctx = await mount(stored.root)
    const handle = await ctx.sessionPersistence.open(stored.id, 'read')
    const full = await handle.read()
    await handle.close()
    const cachePath = tailCachePath(stored.path)
    expect(cachePath).toBeDefined()
    expect(JSON.parse(await readFile(cachePath!, 'utf8'))).toMatchObject({
      version: 1,
      formatVersion: SESSION_FORMAT_VERSION,
      eventCount: stored.events.length,
    })
    const tail = await readTail(ctx, stored.id, 5)
    expect(tail).toBeDefined()
    expect(tail!.events.map(event => event.seq)).toEqual(full.events.slice(-5).map(event => event.seq))
    expect(tail!.events).toEqual(full.events.slice(-5))
    expect(tail!.eventsBaseSeq).toBe(stored.events.length - 5)
    expect(tail!.cursor).toBe(stored.events.length - 1)
  })

  it('returns undefined without a witness so the caller falls back to a full read', async () => {
    const stored = await storedLog()
    const ctx = await mount(stored.root)
    expect(await readTail(ctx, stored.id, 5)).toBeUndefined()
  })

  it('returns undefined when the witness is damaged', async () => {
    const stored = await storedLog()
    const ctx = await mount(stored.root)
    const handle = await ctx.sessionPersistence.open(stored.id, 'read')
    await handle.read()
    await handle.close()
    await writeFile(tailCachePath(stored.path)!, '{not json')
    expect(await readTail(ctx, stored.id, 5)).toBeUndefined()
  })

  it('returns undefined when the validated prefix changed', async () => {
    const stored = await storedLog()
    const ctx = await mount(stored.root)
    const handle = await ctx.sessionPersistence.open(stored.id, 'read')
    await handle.read()
    await handle.close()
    const bytes = await readFile(stored.path)
    const { frames } = scanZstdFrames(bytes)
    // Flip one byte inside the first event frame; the prefix hash must reject it.
    const target = frames[1]!
    const changed = Buffer.from(bytes)
    const offset = target.start + Math.floor((target.end - target.start) / 2)
    changed[offset] = (changed[offset] ?? 0) ^ 0xff
    await writeFile(stored.path, changed)
    expect(await readTail(ctx, stored.id, 5)).toBeUndefined()
  })

  it('returns undefined for a torn last frame and leaves the full read repair path intact', async () => {
    const stored = await storedLog()
    const ctx = await mount(stored.root)
    const handle = await ctx.sessionPersistence.open(stored.id, 'read')
    const full = await handle.read()
    await handle.close()
    const bytes = await readFile(stored.path)
    const { frames } = scanZstdFrames(bytes)
    const last = frames.at(-1)!
    await writeFile(stored.path, bytes.subarray(0, last.start + Math.floor((last.end - last.start) / 2)))
    expect(await readTail(ctx, stored.id, 5)).toBeUndefined()
    const reader = await ctx.sessionPersistence.open(stored.id, 'read')
    const recovered = await reader.read()
    await reader.close()
    expect(recovered.events.length).toBeLessThanOrEqual(full.events.length)
    expect(recovered.events.every((event, seq) => event.seq === seq)).toBe(true)
  })

  it('validates and includes frames appended after the witness', async () => {
    const stored = await storedLog()
    const ctx = await mount(stored.root)
    const handle = await ctx.sessionPersistence.open(stored.id, 'read')
    await handle.read()
    await handle.close()
    const writer = await ctx.sessionPersistence.open(stored.id, 'write')
    const appended = await writer.read()
    const next = appended.events.length
    const event = {
      type: 'turn/start',
      seq: next,
      time: Date.now(),
      data: { turn: 99 },
    } as unknown as SessionEvent
    await writer.append([event])
    await writer.close()
    const tail = await readTail(ctx, stored.id, 3)
    expect(tail).toBeDefined()
    expect(tail!.cursor).toBe(next)
    expect(tail!.events.at(-1)?.seq).toBe(next)
    expect(tail!.events.at(-1)?.type).toBe('turn/start')
    // The witness now covers the appended frame, so a second read stays on the suffix path.
    const again = await readTail(ctx, stored.id, 3)
    expect(again?.cursor).toBe(next)
  })

  it('returns all events when the log is shorter than the requested suffix', async () => {
    const stored = await storedLog(1)
    const ctx = await mount(stored.root)
    const handle = await ctx.sessionPersistence.open(stored.id, 'read')
    await handle.read()
    await handle.close()
    const tail = await readTail(ctx, stored.id, 100)
    expect(tail).toBeDefined()
    expect(tail!.eventsBaseSeq).toBe(0)
    expect(tail!.events).toHaveLength(stored.events.length)
    expect(tail!.cursor).toBe(stored.events.length - 1)
  })
})
