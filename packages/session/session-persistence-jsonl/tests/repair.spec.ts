import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionStore from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NEUTRALIZED_REPAIR_EVENT_TYPE, repairSessionLogBytes, repairSessionLogPrefix, repairSessionRelationships } from '../src/repair.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

describe('mechanical session log repair', () => {
  it('reorders a numerically sorted span to the positional surface slice', () => {
    const events = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 2, surfaceOp: 'append', data: {} },
      { type: 'user/message', seq: 3, surfaceOp: 'append', data: {} },
      {
        type: 'compaction/summary',
        seq: 4,
        data: { shadowedRange: { start: 2, end: 3 }, shadowedSeqs: [3, 2] },
      },
    ]
    const result = repairSessionRelationships(events)
    expect(result.unresolved).toEqual([])
    expect(result.changes).toEqual([
      { seq: 4, type: 'compaction/summary', action: 'reorder-shadowedSeqs', from: [3, 2], to: [2, 3] },
    ])
    expect(events[4]?.data?.['shadowedSeqs']).toEqual([2, 3])
  })

  it('neutralizes a step-owned re-append outside its owning step', () => {
    const events = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
      { type: 'step/end', seq: 2, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 3, data: { turn: 1 } },
      { type: 'developer/message', seq: 4, surfaceOp: 'append', data: { turn: 1, step: 1 } },
    ]
    const result = repairSessionRelationships(events)
    expect(result.changes).toEqual([{ seq: 4, type: 'developer/message', action: 'neutralize-step-orphan' }])
    expect(events[4]).toMatchObject({ type: NEUTRALIZED_REPAIR_EVENT_TYPE, ignorable: true })
    expect(events[4]?.surfaceOp).toBeUndefined()
  })

  it('neutralizes a model-switch progress bracket that never held a summary', () => {
    const modelSwitch = { provider: 'p', model: 'm' }
    const events = [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'compaction/start', seq: 1, ignorable: true, data: { compactionId: 'progress', turn: null, modelSwitch } },
      { type: 'compaction/end', seq: 2, ignorable: true, data: { compactionId: 'progress', turn: null } },
      { type: 'compaction/start', seq: 3, ignorable: true, data: { compactionId: 'cancelled', turn: null, modelSwitch } },
      { type: 'compaction/end', seq: 4, ignorable: true, data: { compactionId: 'cancelled', turn: null, error: 'cancelled' } },
      { type: 'compaction/start', seq: 5, ignorable: true, data: { compactionId: 'crashed', turn: null, modelSwitch } },
    ]
    const result = repairSessionRelationships(events)
    expect(result.unresolved).toEqual([])
    expect(result.changes.map(change => [change.seq, change.action])).toEqual(
      [1, 2, 3, 4, 5].map(seq => [seq, 'neutralize-compaction-progress']),
    )
    for (const event of events.slice(1)) expect(event).toMatchObject({ type: NEUTRALIZED_REPAIR_EVENT_TYPE, ignorable: true })
  })

  it('leaves a real model-switch compaction and a valid failed one unchanged', () => {
    const modelSwitch = { provider: 'p', model: 'm' }
    const events = [
      { type: 'user/message', seq: 0, surfaceOp: 'append', data: {} },
      { type: 'compaction/start', seq: 1, data: { compactionId: 'real', turn: null, modelSwitch } },
      { type: 'compaction/summary', seq: 2, data: { compactionId: 'real', shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0] } },
      { type: 'compaction/end', seq: 3, data: { compactionId: 'real', turn: null } },
      { type: 'compaction/start', seq: 4, data: { compactionId: 'failed', turn: null, modelSwitch } },
      { type: 'compaction/end', seq: 5, data: { compactionId: 'failed', turn: null, error: 'failed' } },
    ]
    const before = structuredClone(events)
    expect(repairSessionRelationships(events).changes).toEqual([])
    expect(events).toEqual(before)
  })

  it('reports a span that cannot be mapped instead of rewriting it', () => {
    const events = [
      { type: 'user/message', seq: 0, surfaceOp: 'append', data: {} },
      { type: 'compaction/summary', seq: 1, data: { shadowedRange: { start: 9, end: 9 }, shadowedSeqs: [9] } },
    ]
    const result = repairSessionRelationships(events)
    expect(result.changes).toEqual([])
    expect(result.unresolved).toHaveLength(1)
  })

  it('round-trips a repaired plaintext log image', async () => {
    const header = { type: 'session', version: 5, id: 'repair-bytes', createdAt: 1, isSeeded: false }
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 2, time: 1, surfaceOp: 'append', data: {} },
      { type: 'user/message', seq: 3, time: 1, surfaceOp: 'append', data: {} },
      { type: 'compaction/summary', seq: 4, time: 1, data: { shadowedRange: { start: 2, end: 3 }, shadowedSeqs: [3, 2] } },
    ]
    const bytes = Buffer.from([header, ...events].map(value => JSON.stringify(value)).join('\n') + '\n')
    const repaired = await repairSessionLogBytes(bytes, 'none')
    expect(repaired.changes).toHaveLength(1)
    const lines = repaired.bytes.toString('utf8').trim().split('\n')
    expect(JSON.parse(lines[5]!).data.shadowedSeqs).toEqual([2, 3])
  })
})

describe('loader self-healing', () => {
  it('repairs a stored span, keeps a byte-identical backup, and loads the session', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-repair-load-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.create(brandString<SessionId>('repair-span'), { meta: { cwd: '/work', createdAt: 1 } })
    const handle = await ctx.sessionPersistence.create(session.header)
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', user('one'), { surfaceOp: 'append' })
    session.append('user/message', user('two'), { surfaceOp: 'append' })
    session.append('compaction/start', { compactionId: 'c1' as never, turn: 1 })
    session.append('compaction/summary', {
      compactionId: 'c1' as never,
      summary: [{ type: 'text', text: 'summary' }],
      shadowedRange: { start: 2 as never, end: 3 as never },
      shadowedSeqs: [2, 3] as never,
      shadowedTokenCount: 2,
      provider: 'fixture',
      model: 'fixture',
    })
    session.append('compaction/end', { compactionId: 'c1' as never, turn: 1 })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessions.flush(session)
    await handle.close()

    const files = await readdir(root, { recursive: true, withFileTypes: true })
    const file = files.find(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    if (file === undefined) throw new Error('stored session file missing')
    const path = join(file.parentPath, file.name)
    const original = await readFile(path, 'utf8')
    const corrupted = original.replace('"shadowedSeqs":[2,3]', '"shadowedSeqs":[3,2]')
    await writeFile(path, corrupted)

    const reader = await ctx.sessionPersistence.open(session.id, 'read')
    try {
      const read = await reader.read()
      expect(read.events.map(event => event.type)).toContain('compaction/summary')
      const service = ctx.sessionPersistence as unknown as {
        repairNotice?: (id: SessionId) => { changes: unknown[]; backupPath: string } | undefined
      }
      const notice = service.repairNotice?.(session.id)
      expect(notice?.changes).toHaveLength(1)
      expect(notice?.backupPath).toContain('.repair-backup-')
      expect(await readFile(notice!.backupPath, 'utf8')).toBe(corrupted)
    } finally {
      await reader.close()
    }
  })

  it('loads a log with a model-switch progress bracket written inside an open turn', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-repair-progress-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.create(brandString<SessionId>('repair-progress'), { meta: { cwd: '/work', createdAt: 1 } })
    const handle = await ctx.sessionPersistence.create(session.header)
    session.append('turn/start', { turn: 1 })
    session.append('compaction/start', {
      compactionId: 'p1' as never, turn: 1, modelSwitch: { provider: 'p', model: 'm' },
    }, { ignorable: true })
    session.append('compaction/end', { compactionId: 'p1' as never, turn: 1, error: 'x' }, { ignorable: true })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessions.flush(session)
    await handle.close()

    const files = await readdir(root, { recursive: true, withFileTypes: true })
    const file = files.find(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    if (file === undefined) throw new Error('stored session file missing')
    const path = join(file.parentPath, file.name)
    // The released writer used `turn: null` and closed without error or summary.
    const lines = (await readFile(path, 'utf8')).split('\n').map((line) => {
      if (!line.includes('"compactionId":"p1"')) return line
      const row = JSON.parse(line) as { data: Record<string, unknown> }
      row.data['turn'] = null
      delete row.data['error']
      return JSON.stringify(row)
    })
    await writeFile(path, lines.join('\n'))

    const reader = await ctx.sessionPersistence.open(session.id, 'read')
    try {
      const read = await reader.read()
      expect(read.events.map(event => event.type)).toEqual([
        'turn/start', NEUTRALIZED_REPAIR_EVENT_TYPE, NEUTRALIZED_REPAIR_EVENT_TYPE, 'turn/end',
      ])
    } finally {
      await reader.close()
    }
  })

  it('opens unknown corruption read-only at the valid prefix and refuses writes', { timeout: 20_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-repair-prefix-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.create(brandString<SessionId>('repair-prefix'), { meta: { cwd: '/work', createdAt: 1 } })
    const handle = await ctx.sessionPersistence.create(session.header)
    for (const turn of [1, 2]) {
      session.append('turn/start', { turn })
      session.append('step/start', { turn, step: 1 })
      session.append('user/message', user(`turn ${String(turn)}`), { surfaceOp: 'append' })
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    await ctx.sessions.flush(session)
    await handle.close()

    const files = await readdir(root, { recursive: true, withFileTypes: true })
    const file = files.find(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    if (file === undefined) throw new Error('stored session file missing')
    const path = join(file.parentPath, file.name)
    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
    // Corrupt the second turn start without touching the first turn's prefix.
    lines[6] = '{"type":"turn/start","seq":6,'
    await writeFile(path, lines.join('\n') + '\n')

    const reader = await ctx.sessionPersistence.open(session.id, 'read')
    try {
      const read = await reader.read()
      expect(read.events.length).toBe(5)
      expect(read.events.every(event => event.seq < 5)).toBe(true)
      const snapshot = await ctx.sessionPersistence.stat(session.id)
      expect(snapshot?.repairNotice?.truncatedAt?.seq).toBe(5)
      expect(await readFile(path, 'utf8')).toContain('"type":"turn/start","seq":6,')
    } finally {
      await reader.close()
    }
    await expect(ctx.sessionPersistence.open(session.id, 'write')).rejects.toThrow(/read-only/u)
  })

  it('extracts the valid prefix bytes from a damaged plaintext image', async () => {
    const header = { type: 'session', version: 5, id: 'prefix-bytes', createdAt: 1, isSeeded: false }
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 2, time: 1, surfaceOp: 'append', data: {} },
    ]
    const lines = [header, ...events].map(value => JSON.stringify(value))
    const bytes = Buffer.from(`${lines.join('\n')}\n{"broken":\n`, 'utf8')
    const prefix = await repairSessionLogPrefix(bytes, 'none')
    expect(prefix?.eventCount).toBe(3)
    expect(prefix?.droppedFrom).toBe(3)
    const decoded = prefix!.bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    expect(decoded).toHaveLength(4)
  })
})
