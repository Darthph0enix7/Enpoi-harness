/** Damage is diagnosed once per file state and never hides the intact events. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { expectReadOnlyPrefix } from './read-only-prefix.ts'

const id = brandString<SessionId>('damaged-log')
const turn = (number: number) => [
  { type: 'turn/start', data: { turn: number } },
  { type: 'turn/end', data: { turn: number, reason: { kind: 'completed' } } },
]
const orphanResult = { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, step: 1, message: {
  id: 'orphan', role: 'tool', toolCallId: 'missing', source: { kind: 'tool', callId: 'missing' }, content: [{ type: 'text', text: 'x' }],
} } }

describe.each(['none', 'zstd'] as const)('damaged log (%s)', (compression) => {
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'dsh-damaged-log-'))
    const ctx = new Context()
    onTestFinished(async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    })
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    const path = generationLogPath(root, undefined, id, SESSION_FORMAT_VERSION, compression)
    const store = async (rows: readonly object[]): Promise<void> => {
      const header = { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1, delegationDepth: 0, isSeeded: false }
      const lines = [header, ...rows.map((row, seq) => ({ ...row, seq, time: seq + 1 }))].map(row => `${JSON.stringify(row)}\n`)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, compression === 'none' ? lines.join('') : Buffer.concat(await Promise.all(lines.map(compressZstdFrame))))
    }
    const warnings = vi.spyOn(ctx.logger, 'warn')
    return { ctx, path, store, diagnoses: () => warnings.mock.calls.filter(([line]) => String(line).includes('read-only')).length }
  }

  it('diagnoses an unchanged file once, however often it is opened', async () => {
    const f = await fixture()
    await f.store([...turn(1), orphanResult, ...turn(2)])
    const before = await readFile(f.path)
    await Promise.all([1, 2, 3].map(async () => { await expectReadOnlyPrefix(f.ctx, id, /open turn and step/) }))
    await expectReadOnlyPrefix(f.ctx, id, /open turn and step/)
    await expect(f.ctx.sessionPersistence.open(id, 'write')).rejects.toThrow(/read-only/)
    expect(f.diagnoses()).toBe(1)
    expect(await readFile(f.path)).toEqual(before)
  })

  it('reads a file again after it changed', async () => {
    const f = await fixture()
    await f.store([...turn(1), orphanResult])
    await expectReadOnlyPrefix(f.ctx, id, /open turn and step/)
    await f.store([...turn(1), ...turn(2)])
    const handle = await f.ctx.sessionPersistence.open(id, 'write')
    try {
      expect((await handle.read()).events).toHaveLength(4)
    } finally {
      await handle.close()
    }
    expect((await f.ctx.sessionPersistence.stat(id))?.repairNotice).toBeUndefined()
  })

  it('refuses a log without one valid event, and remembers that too', async () => {
    const f = await fixture()
    await f.store([orphanResult])
    await expect(f.ctx.sessionPersistence.open(id, 'read')).rejects.toThrow(/open turn and step/)
    await expect(f.ctx.sessionPersistence.open(id, 'read')).rejects.toThrow(/open turn and step/)
  })
})
