/** Native JSONL reads enforce developer relationships before exposing stored data. */
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import { expectReadOnlyPrefix } from './read-only-prefix.ts'

const id = brandString<SessionId>('native-developer-admission')
const modes = (['none', 'zstd'] as const).flatMap(compression => (['read', 'write'] as const).map(access => ({ compression, access })))
const coordinates = { turn: 1, step: 1 }
const developer = { type: 'developer/message', surfaceOp: 'append', data: {
  ...coordinates, message: { id: 'developer', role: 'developer', source: { kind: 'tool-registry' }, content: [], extra: { retained: true } },
} }

describe.each(modes)('native developer admission ($compression, $access)', ({ compression, access }) => {
  async function stored(event: object, corruptPrefix = false) {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-developer-'))
    const ctx = new Context()
    onTestFinished(async () => {
      try {
        await ctx.fiber.dispose()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: coordinates },
      { type: 'system/message', surfaceOp: 'append', data: {
        ...coordinates, message: { id: 'system', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'System' }] },
      } },
      { type: 'request/header', data: { reason: 'initial', header: { config: { provider: 'test', model: 'test' }, tools: [{ name: 'search', description: 'Historical', parameters: {} }] } } },
      event,
    ].map((row, seq) => ({ ...row, seq, time: seq + 1 }))
    const header = { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1, delegationDepth: 0, isSeeded: false }
    const lines = [header, ...events].map(value => JSON.stringify(value) + '\n')
    if (corruptPrefix) lines.splice(-1, 0, '{invalid json}\n')
    const bytes = compression === 'none' ? Buffer.from(lines.join('')) : Buffer.concat(await Promise.all(lines.map(compressZstdFrame)))
    const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, compression)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    return { ctx, path, bytes, events }
  }

  it.each([false, true])('preserves an empty developer node and additional metadata on a valid open step (ignorable: %s)', async (ignorable) => {
    const { ctx, path, bytes, events } = await stored({ ...developer, ...(ignorable ? { ignorable: true } : {}) })
    const handle = await ctx.sessionPersistence.open(id, access)
    try {
      expect((await handle.read()).events).toEqual(events)
    } finally {
      await handle.close()
    }
    expect(await readFile(path)).toEqual(bytes)
  })


  it('reads name-only additions bound to their historical header without copying definitions', async () => {
    const event = { ...developer, data: { ...developer.data, headerSeq: 3, message: {
      ...developer.data.message, content: [{ type: 'tool-removal', toolName: 'old' }, { type: 'tool-addition', toolName: 'search' }],
    } } }
    const { ctx, path, bytes, events } = await stored(event)
    const handle = await ctx.sessionPersistence.open(id, access)
    try {
      expect((await handle.read()).events).toEqual(events)
    } finally {
      await handle.close()
    }
    expect(await readFile(path)).toEqual(bytes)
  })

  it.each([
    { headerSeq: 0, toolName: 'search', error: /earlier request\/header/ },
    { headerSeq: 4, toolName: 'search', error: /must name an earlier event/ },
    { headerSeq: 3, toolName: 'absent', error: /exactly one tool/ },
  ])('refuses invalid historical schema binding %# without rewriting the generation', async ({ headerSeq, toolName, error }) => {
    const event = { ...developer, data: { ...developer.data, headerSeq, message: {
      ...developer.data.message, content: [{ type: 'tool-addition', toolName }],
    } } }
    const { ctx, path, bytes } = await stored(event)
    if (access === 'read') await expectReadOnlyPrefix(ctx, id, error)
    else await expect(ctx.sessionPersistence.open(id, access)).rejects.toThrow(error)
    expect(await readFile(path)).toEqual(bytes)
  })

  it('opens the valid prefix read-only when a corrupt row hides later developer data', async () => {
    const invalid = { ...developer, ignorable: true, data: { ...developer.data, message: {
      ...developer.data.message, content: [{ type: 'tool-addition', toolName: 'search', tool: null }],
    } } }
    const { ctx, path, bytes } = await stored(invalid, true)
    if (access === 'write') {
      // A damaged artifact may only be read at its prefix; appending would
      // rewrite away the unreadable tail.
      await expect(ctx.sessionPersistence.open(id, 'write')).rejects.toThrow(/read-only/u)
    } else {
      const handle = await ctx.sessionPersistence.open(id, 'read')
      try {
        const read = await handle.read()
        expect(read.events).toHaveLength(4)
        expect(read.events.at(-1)?.type).toBe('request/header')
      } finally {
        await handle.close()
      }
      const snapshot = await ctx.sessionPersistence.stat(id)
      expect(snapshot?.repairNotice?.truncatedAt?.seq).toBe(4)
    }
    // The damaged generation is never rewritten.
    expect(await readFile(path)).toEqual(bytes)
  })

  it('mechanically repairs a developer event outside its step and keeps a backup', async () => {
    const event = { ...developer, data: { ...developer.data, step: 2 } }
    const { ctx, path, bytes } = await stored(event)
    const handle = await ctx.sessionPersistence.open(id, access)
    try {
      const read = await handle.read()
      expect(read.events.some(row => String((row as { type: string }).type) === 'plugin:repair/preserved-surface-event')).toBe(true)
    } finally {
      await handle.close()
    }
    const now = await readFile(path)
    expect(now).not.toEqual(bytes)
    const backups = (await readdir(dirname(path))).filter(name => name.includes('.repair-backup-'))
    expect(backups).toHaveLength(1)
    expect(await readFile(join(dirname(path), backups[0]!))).toEqual(bytes)
  })

  it('still refuses a developer replacement of the protected system head without rewriting the generation', async () => {
    const event = {
      ...developer, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, sourceEventSeqs: [2],
    }
    const { ctx, path, bytes } = await stored(event)
    if (access === 'read') {
      await expectReadOnlyPrefix(ctx, id, /protected system head/)
    } else {
      const opened = ctx.sessionPersistence.open(id, access)
      await expect(opened).rejects.toBeInstanceOf(SessionPersistenceCorruptionError)
      await expect(opened).rejects.toThrow(/protected system head/)
    }
    expect(await readFile(path)).toEqual(bytes)
    expect((await readdir(dirname(path))).filter(name => name !== 'session.lock')).toHaveLength(1)
  })
})
