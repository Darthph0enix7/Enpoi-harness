import { Context } from '@deepseek-ai/cordis'
import { KNOWN_SESSION_EVENT_TYPES, SESSION_FORMAT_VERSION, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { generationLogPath, scanLog } from '../src/format.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const id = brandString<SessionId>('current-admission')
const header = { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1000, isSeeded: false, delegationDepth: 0 }
const start = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
const prefix = [header, start].map(row => JSON.stringify(row)).join('\n') + '\n'
const obsoleteTypes = ['tool/code-dispatch-start', 'tool/code-dispatch'] as const

function obsoleteEvent(type: string, ignorable?: true) {
  return {
    type, seq: 1, time: 2,
    data: { rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'read', arguments: {} },
    ...(ignorable ? { ignorable } : {}),
  }
}

describe('current event admission at EOF', () => {
  let root: string
  let ctx: Context

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-current-admission-'))
    ctx = new Context()
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  })

  afterEach(async () => {
    try {
      await ctx?.fiber.dispose()
    } finally {
      if (root !== undefined) await rm(root, { recursive: true, force: true })
    }
  })

  async function store(bytes: Buffer): Promise<string> {
    const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, 'none')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
    return path
  }

  it.each([{ surfaceOp: 'append' }, { sourceEventSeqs: [] }])('refuses unknown required metadata %j without truncating a provider append', async (metadata) => {
    const event = { type: 'future/required', seq: 0, time: 1, data: {}, ...metadata }
    const bytes = Buffer.from([header, event].map(row => JSON.stringify(row)).join('\n') + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [event], committedBytes: bytes.length })
    const path = await store(bytes)
    const sourceStat = await stat(path)
    for (const access of ['read', 'write'] as const) {
      const operation = async () => {
        const handle = await ctx.sessionPersistence.open(id, access)
        try {
          if (access === 'read') await handle.read()
          else await handle.append([{ type: 'turn/start', seq: SessionSeq(1), time: 2, data: { turn: 1 } }])
        } finally {
          await handle.close()
        }
      }
      await expect(operation()).rejects.toThrow('unknown to this harness and not marked ignorable')
      expect(await readFile(path)).toEqual(bytes)
      expect(await stat(path)).toMatchObject({ dev: sourceStat.dev, ino: sourceStat.ino })
    }
  })

  it('reads current-format logs carrying legacy tool-workflow records without throwing', async () => {
    const legacyTypes = [
      'tool-workflow/run-start',
      'tool-workflow/agent-start',
      'tool-workflow/agent-end',
      'tool-workflow/run-end',
    ] as const
    for (const type of legacyTypes) expect(KNOWN_SESSION_EVENT_TYPES.has(type), type).toBe(true)
    const legacy = [
      header,
      start,
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      { type: 'tool-workflow/run-start', seq: 2, time: 3, data: { runId: 'run-1', name: 'snapshot-flow' } },
      { type: 'tool-workflow/agent-start', seq: 3, time: 4, data: { runId: 'run-1', seq: 1, label: 'worker', phase: 'Run', childId: 'child-1' } },
      { type: 'tool-workflow/agent-end', seq: 4, time: 5, data: { runId: 'run-1', seq: 1, outcome: 'completed' } },
      { type: 'tool-workflow/run-end', seq: 5, time: 6, data: { runId: 'run-1', stopReason: 'completed' } },
      { type: 'step/end', seq: 6, time: 8, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 7, time: 9, data: { turn: 1, reason: { kind: 'completed' } } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n'
    const bytes = Buffer.from(legacy)
    expect(scanLog(bytes).events.map(event => event.type)).toEqual([
      'turn/start', 'step/start', 'tool-workflow/run-start', 'tool-workflow/agent-start',
      'tool-workflow/agent-end', 'tool-workflow/run-end', 'step/end', 'turn/end',
    ])
    await store(bytes)
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      const loaded = await handle.read()
      expect(loaded.events.map(event => event.type)).toContain('tool-workflow/run-start')
      expect(loaded.events.map(event => event.type)).toContain('tool-workflow/run-end')
    } finally {
      await handle.close()
    }
  })

  it.each(obsoleteTypes)('retains ignorable %s through scanning and a provider append', async (type) => {
    const event = obsoleteEvent(type, true)
    const bytes = Buffer.from(prefix + JSON.stringify(event) + '\n')
    expect(scanLog(bytes)).toMatchObject({ events: [start, event], committedBytes: bytes.length })
    const path = await store(bytes)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    try {
      expect((await writer.read()).events).toEqual([start, event])
      await writer.append([{
        type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } },
      }])
    } finally {
      await writer.close()
    }
    expect((await readFile(path)).subarray(0, bytes.length)).toEqual(bytes)
  })

})
