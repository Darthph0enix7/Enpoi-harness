import { link, lstat, mkdir, mkdtemp, open, opendir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { encodeAuditSegment, writeDurableAudit } from '../src/audit.ts'
import type { JobGuardAuditRecord } from '../src/types.ts'

vi.mock('node:fs/promises', { spy: true })

const record: JobGuardAuditRecord = {
  t: 1, jobId: 'job', fence: 1, toolName: 'tool', callId: '幕',
  argsHash: '0'.repeat(64), decision: 'allow', reasonCode: 'ADMITTED',
}
const line = `${JSON.stringify(record)}\n`
const bytes = Buffer.byteLength(line)
const roots: string[] = []

async function makeAuditDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-quota-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  vi.clearAllMocks()
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

it('serializes the file cap across concurrent sessions and inventories only once', async () => {
  const auditDir = join(await makeAuditDir(), 'audit')
  const options = { auditDir, auditMaxBytes: 3 * bytes, auditMaxFiles: 2 }
  const sessions = ['one', 'two', 'three', 'four']
  const results = await Promise.allSettled(sessions.map(sessionKey => writeDurableAudit({ ...options, sessionKey }, record)))
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'rejected'])
  await writeDurableAudit({ ...options, sessionKey: 'one' }, record)
  expect((await readdir(auditDir)).sort()).toEqual(['one.jsonl', 'two.jsonl'])
  expect(await readFile(join(auditDir, 'one.jsonl'), 'utf8')).toBe(line.repeat(2))
  expect(opendir).toHaveBeenCalledTimes(1)
})

it('charges UTF-8 bytes across sessions and creates no file when full', async () => {
  const auditDir = await makeAuditDir()
  const options = { auditDir, auditMaxBytes: 4 * bytes, auditMaxTotalBytes: 2 * bytes }
  const results = await Promise.allSettled(['one', 'two', 'three'].map(sessionKey => writeDurableAudit({ ...options, sessionKey }, record)))
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
  await expect(writeDurableAudit({ ...options, sessionKey: 'two' }, record)).rejects.toThrow('directory byte limit')
  await expect(writeDurableAudit({ ...options, sessionKey: 'three' }, record)).rejects.toThrow('directory byte limit')
  const names = (await readdir(auditDir)).sort()
  expect(names).toEqual(['one.jsonl', 'two.jsonl'])
  expect(await Promise.all(names.map(async name => (await stat(join(auditDir, name))).size))).toEqual([bytes, bytes])
  expect(opendir).toHaveBeenCalledTimes(1)
})

it('refuses a target inspection error without blocking the next session', async () => {
  const auditDir = await makeAuditDir()
  const options = { auditDir, auditMaxBytes: bytes, auditMaxFiles: 1 }
  await expect(writeDurableAudit({ ...options, sessionKey: 'a'.repeat(4096) }, record)).rejects.toMatchObject({ code: 'ENAMETOOLONG' })
  await writeDurableAudit({ ...options, sessionKey: 'valid' }, record)
  expect(await readdir(auditDir)).toEqual(['valid.jsonl'])
  expect(opendir).toHaveBeenCalledTimes(1)
})

it('counts prior-run files but leaves unrelated entries and unsafe targets alone', async () => {
  const auditDir = await makeAuditDir()
  const existingKey = 'prior/run'
  const existingName = `${encodeAuditSegment(existingKey)}.jsonl`
  const ignored = ['not an audit.jsonl', 'notes.txt']
  for (const name of ignored) await writeFile(join(auditDir, name), 'x'.repeat(10 * bytes), { mode: 0o600 })
  await writeFile(join(auditDir, existingName), line, { mode: 0o600 })
  await mkdir(join(auditDir, 'nested.jsonl'))
  await link(join(auditDir, 'notes.txt'), join(auditDir, 'hard.jsonl'))
  await symlink('notes.txt', join(auditDir, 'sym.jsonl'))

  const options = { auditDir, auditMaxBytes: 4 * bytes, auditMaxFiles: 1, auditMaxTotalBytes: 2 * bytes }
  await expect(writeDurableAudit({ ...options, sessionKey: 'new' }, record)).rejects.toThrow('file count limit')
  await writeDurableAudit({ ...options, sessionKey: existingKey }, record)
  await expect(writeDurableAudit({ ...options, sessionKey: existingKey }, record)).rejects.toThrow('directory byte limit')
  for (const sessionKey of ['nested', 'hard', 'sym']) {
    await expect(writeDurableAudit({ ...options, sessionKey }, record)).rejects.toThrow(/not (?:a regular file|private)/)
  }
  expect((await readdir(auditDir)).sort()).toEqual([...ignored, existingName, 'hard.jsonl', 'nested.jsonl', 'sym.jsonl'].sort())
  expect(await readFile(join(auditDir, 'notes.txt'), 'utf8')).toBe('x'.repeat(10 * bytes))
  expect(await readFile(join(auditDir, existingName), 'utf8')).toBe(line.repeat(2))
  expect((await lstat(join(auditDir, 'sym.jsonl'))).isSymbolicLink()).toBe(true)
})

it('preserves a prior inventory already over the cap and makes no further changes', async () => {
  const auditDir = await makeAuditDir()
  const names = ['one.jsonl', 'two.jsonl']
  for (const name of names) await writeFile(join(auditDir, name), line, { mode: 0o600 })
  const options = { auditDir, auditMaxBytes: 4 * bytes, sessionKey: 'one' }
  await expect(writeDurableAudit({ ...options, auditMaxFiles: 1 }, record)).rejects.toThrow('file count limit')
  await expect(writeDurableAudit({ ...options, auditMaxTotalBytes: bytes }, record)).rejects.toThrow('directory byte limit')
  expect((await readdir(auditDir)).sort()).toEqual(names)
  expect(await Promise.all(names.map(name => readFile(join(auditDir, name), 'utf8')))).toEqual([line, line])
})

it('recounts bytes left on disk when an append writes but fails to sync', async () => {
  const auditDir = await makeAuditDir()
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await actual.open(...args)
    vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('sync failed'))
    return handle
  })

  const options = { auditDir, auditMaxBytes: 4 * bytes, auditMaxTotalBytes: bytes }
  await expect(writeDurableAudit({ ...options, sessionKey: 'one' }, record)).rejects.toThrow('sync failed')
  await expect(writeDurableAudit({ ...options, sessionKey: 'two' }, record)).rejects.toThrow('directory byte limit')
  expect(await readdir(auditDir)).toEqual(['one.jsonl'])
  expect(await readFile(join(auditDir, 'one.jsonl'), 'utf8')).toBe(line)
  expect(opendir).toHaveBeenCalledTimes(2)
})
