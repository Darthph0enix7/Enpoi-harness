import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeDurableAudit } from '../src/audit.ts'
import type { JobGuardAuditRecord } from '../src/types.ts'

const record: JobGuardAuditRecord = {
  t: 1, jobId: 'job', fence: 1, toolName: 'tool', callId: 'win',
  argsHash: '0'.repeat(64), decision: 'allow', reasonCode: 'ADMITTED',
}

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('audit storage platform semantics', () => {
  it('skips POSIX mode bits on win32 but keeps symlink and content guards', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-win32-'))
    roots.push(root)
    const auditDir = join(root, 'audit')
    await mkdir(auditDir, { mode: 0o755 })
    const file = join(auditDir, 'sess.jsonl')
    await writeFile(file, '', { mode: 0o644 })
    const options = { auditDir, auditMaxBytes: 4096 }
    // POSIX mode checks still reject a world-readable directory/file.
    await expect(writeDurableAudit({ ...options, sessionKey: 'sess' }, record)).rejects.toThrow()
    // win32 ignores POSIX mode bits and appends successfully.
    await writeDurableAudit({ ...options, sessionKey: 'sess', platform: 'win32' }, record)
    expect(await readFile(file, 'utf8')).toBe(`${JSON.stringify(record)}\n`)
    // The symlink guard still applies on win32.
    const symlinkKey = 'symlink'
    await chmod(auditDir, 0o755)
    await symlink(join(root, 'outside'), join(auditDir, `${symlinkKey}.jsonl`))
    await expect(writeDurableAudit({ ...options, sessionKey: symlinkKey, platform: 'win32' }, record)).rejects.toThrow()
  })
})
