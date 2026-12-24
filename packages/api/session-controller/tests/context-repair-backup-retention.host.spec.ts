/** Context-repair backup directory retention coverage. */

import { chmod, mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createContextRepairBackupDirectory } from '../src/context-repair.ts'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('context repair backup retention', () => {
  it('keeps the newest five backups and never removes one younger than 30 days', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-repair-retention-'))
    roots.push(root)
    await chmod(root, 0o700)
    const now = Date.now() / 1000
    const old = now - 60 * 24 * 60 * 60
    for (let index = 0; index < 7; index += 1) {
      const dir = join(root, `context-repair-old${index}`)
      await mkdir(dir)
      await utimes(dir, old + index, old + index)
    }
    for (let index = 0; index < 3; index += 1) {
      const dir = join(root, `context-repair-young${index}`)
      await mkdir(dir)
      await utimes(dir, now - 60, now - 60)
    }
    // Non-matching entries are never candidates.
    const other = join(root, 'other-dir')
    await mkdir(other)
    await utimes(other, old, old)
    const keepFile = join(root, 'keep.txt')
    await writeFile(keepFile, 'keep')
    await utimes(keepFile, old, old)

    const created = await createContextRepairBackupDirectory(root)
    const remaining = (await readdir(root)).sort()
    // Newest 5 = created + 3 young + 1 newest old; the 6 older ones are removed.
    expect(remaining).toContain(created.split('/').pop())
    expect(remaining).toContain('context-repair-young0')
    expect(remaining).toContain('context-repair-young1')
    expect(remaining).toContain('context-repair-young2')
    expect(remaining).toContain('context-repair-old6')
    for (let index = 0; index < 6; index += 1) {
      expect(remaining).not.toContain(`context-repair-old${index}`)
    }
    expect(remaining).toContain('other-dir')
    expect((await stat(keepFile)).isFile()).toBe(true)
  })
})
