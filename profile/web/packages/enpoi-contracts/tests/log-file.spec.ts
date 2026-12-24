import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appendCappedLog, pruneDirectoryEntries } from '../src/log-file.ts'

const roots: string[] = []
async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-log-file-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('appendCappedLog', () => {
  it('rotates the active log to one older file when the next line exceeds the cap', async () => {
    const root = await scratch()
    const file = join(root, 'logs', 'enpoi-test.log')
    await mkdir(join(root, 'logs'), { recursive: true })
    await writeFile(file, 'old-line\n')
    appendCappedLog(file, 'new-line\n', { maxBytes: 10 })
    expect(await readFile(file, 'utf8')).toBe('new-line\n')
    expect(await readFile(`${file}.1`, 'utf8')).toBe('old-line\n')
    // A second rotation replaces the single predecessor; no unbounded chain.
    appendCappedLog(file, 'third-line\n', { maxBytes: 10 })
    expect(await readFile(file, 'utf8')).toBe('third-line\n')
    expect(await readFile(`${file}.1`, 'utf8')).toBe('new-line\n')
    expect((await readdir(join(root, 'logs'))).sort()).toEqual(['enpoi-test.log', 'enpoi-test.log.1'])
  })

  it('creates a missing directory and leaves sibling data untouched', async () => {
    const root = await scratch()
    const file = join(root, 'logs', 'enpoi-test.log')
    const protectedFile = join(root, 'memory.db')
    await writeFile(protectedFile, 'protected')
    appendCappedLog(file, 'line\n', { maxBytes: 1024 })
    expect(await readFile(file, 'utf8')).toBe('line\n')
    expect(await readFile(protectedFile, 'utf8')).toBe('protected')
  })

  it('keeps appending when the active log cannot be rotated', async () => {
    const root = await scratch()
    const file = join(root, 'logs', 'enpoi-test.log')
    await mkdir(join(root, 'logs'), { recursive: true })
    await writeFile(file, 'old\n')
    // A directory at the predecessor path makes the rename fail; the append still lands.
    await mkdir(`${file}.1`)
    appendCappedLog(file, 'new\n', { maxBytes: 1 })
    expect(await readFile(file, 'utf8')).toBe('old\nnew\n')
  })
})

describe('pruneDirectoryEntries', () => {
  it('keeps the newest entries and never removes one younger than the minimum age', async () => {
    const root = await scratch()
    const dir = join(root, 'backups')
    await mkdir(dir, { recursive: true })
    const now = Date.now() / 1000
    const old = now - 60 * 24 * 60 * 60
    for (let index = 0; index < 7; index += 1) {
      const path = join(dir, `stamp-old-${index}`)
      await mkdir(path)
      await utimes(path, old + index, old + index)
    }
    for (let index = 0; index < 3; index += 1) {
      const path = join(dir, `stamp-young-${index}`)
      await mkdir(path)
      await utimes(path, now - 60, now - 60)
    }
    const removed = pruneDirectoryEntries(dir, {
      keep: 5,
      minAgeMs: 30 * 24 * 60 * 60 * 1000,
      match: name => name.startsWith('stamp-'),
    })
    // Newest 5 = 3 young + 2 newest old; the 5 older ones are removed.
    expect(removed.sort()).toEqual(['stamp-old-0', 'stamp-old-1', 'stamp-old-2', 'stamp-old-3', 'stamp-old-4'])
    const remaining = (await readdir(dir)).sort()
    expect(remaining).toEqual([
      'stamp-old-5', 'stamp-old-6', 'stamp-young-0', 'stamp-young-1', 'stamp-young-2',
    ])
  })

  it('ignores non-matching entries and a missing directory', async () => {
    const root = await scratch()
    const dir = join(root, 'backups')
    await mkdir(dir, { recursive: true })
    const old = Date.now() / 1000 - 60 * 24 * 60 * 60
    for (let index = 0; index < 3; index += 1) {
      const path = join(dir, `stamp-${index}`)
      await mkdir(path)
      await utimes(path, old + index, old + index)
    }
    const keepFile = join(dir, 'keep.txt')
    await writeFile(keepFile, 'keep')
    await utimes(keepFile, old, old)
    const removed = pruneDirectoryEntries(dir, { keep: 1, match: name => name.startsWith('stamp-') })
    expect(removed.sort()).toEqual(['stamp-0', 'stamp-1'])
    expect((await stat(keepFile)).isFile()).toBe(true)
    expect(pruneDirectoryEntries(join(root, 'missing'), { keep: 1 })).toEqual([])
  })
})
