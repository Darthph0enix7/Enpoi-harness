import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { generationLogPath } from '../src/format.ts'
import { scanZstdFrames } from '../src/zstd.ts'

const roots: string[] = []
const contexts: Context[] = []

async function freshRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-w145-torn-'))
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

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function storedLog(): Promise<{ root: string; id: SessionId; path: string; bytes: Buffer; events: readonly SessionEvent[] }> {
  const root = await freshRoot()
  const id = brandString<SessionId>('torn-zstd')
  const ctx = await mount(root)
  const session = ctx.sessions.create(id)
  const handle = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  await ctx.sessions.flush(session)
  session.append('step/start', { turn: 1, step: 1 })
  await ctx.sessions.flush(session)
  session.append('user/message', user('hello'), { surfaceOp: 'append' })
  await ctx.sessions.flush(session)
  session.append('step/end', { turn: 1, step: 1 })
  await ctx.sessions.flush(session)
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await ctx.sessions.flush(session)
  const events = session.snapshotEvents()
  await handle.close()
  await ctx.fiber.dispose()
  const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, 'zstd')
  return { root, id, path, bytes: await readFile(path), events }
}

describe('deterministic torn Zstandard tails', () => {
  it('opens every truncation for reading and for writing or read-only at the last valid event', async () => {
    const stored = await storedLog()
    const { frames } = scanZstdFrames(stored.bytes)
    expect(frames.length).toBeGreaterThanOrEqual(3)
    const last = frames.at(-1)!
    const previous = frames.at(-2)!
    const positions = [
      last.start + 1,
      last.start + Math.floor((last.end - last.start) / 2),
      last.end - 1,
      previous.start + Math.floor((previous.end - previous.start) / 2),
    ]
    for (const position of positions) {
      const root = await freshRoot()
      const target = join(root, relative(stored.root, stored.path))
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, stored.bytes.subarray(0, position))

      const readerCtx = await mount(root)
      const reader = await readerCtx.sessionPersistence.open(stored.id, 'read')
      const loaded = await reader.read()
      expect(loaded.events.length).toBeLessThanOrEqual(stored.events.length)
      expect(loaded.events.every((event, seq) => event.seq === seq && event.type === stored.events[seq]?.type)).toBe(true)
      await reader.close()
      await readerCtx.fiber.dispose()

      const writerCtx = await mount(root)
      try {
        const writer = await writerCtx.sessionPersistence.open(stored.id, 'write')
        await writer.close()
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toMatch(/damaged|corrupt|read-only|valid prefix/i)
      }
      await writerCtx.fiber.dispose()

      // A read after the write attempt must still succeed.
      const verifyCtx = await mount(root)
      const verify = await verifyCtx.sessionPersistence.open(stored.id, 'read')
      const verified = await verify.read()
      expect(verified.events.length).toBe(loaded.events.length)
      await verify.close()
      await verifyCtx.fiber.dispose()
    }
  })
})
