import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureStickIdentity, isRemovalError, StickWatcher, type StickStat } from '../src/stick-watch.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stick-watch-'))
  dirs.push(dir)
  return dir
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code })
}

describe('stick removal watcher', () => {
  it('recognises the error codes a vanished volume reports', () => {
    for (const code of ['ENOENT', 'ENODEV', 'ENXIO', 'EIO', 'ENOTDIR', 'EACCES', 'EPERM', 'EBADF', 'EINVAL']) {
      expect(isRemovalError(errno(code)), code).toBe(true)
    }
    expect(isRemovalError(errno('EMFILE'))).toBe(false)
    expect(isRemovalError(new Error('no code'))).toBe(false)
  })

  it('captures the data folder and key file identity', () => {
    const dir = scratch()
    writeFileSync(join(dir, 'key.json'), '{}')
    const identity = captureStickIdentity(dir)
    expect(identity.dev).toBeTypeOf('bigint')
    expect(identity.ino).toBeTypeOf('bigint')
    expect(identity.keyIno).not.toBe(identity.ino)
  })

  it('does not end a healthy session on a short I/O hiccup', () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let fail = false
    const removed: string[] = []
    const watcher = new StickWatcher({
      dataDir: '/stick',
      stat: (path) => {
        if (fail) throw errno('EIO')
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      failureThreshold: 3,
      minFailureMs: 2000,
      onRemoved: (reason) => { removed.push(reason) },
    })
    watcher.checkNow()
    fail = true
    watcher.checkNow()
    now = 1000
    watcher.checkNow()
    fail = false
    now = 2000
    watcher.checkNow()
    expect(removed).toEqual([])
  })

  it('reports removal after the threshold and minimum window', () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let fail = false
    const removed: string[] = []
    const watcher = new StickWatcher({
      dataDir: '/stick',
      stat: (path) => {
        if (fail) throw errno('ENODEV')
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      failureThreshold: 3,
      minFailureMs: 2000,
      onRemoved: (reason) => { removed.push(reason) },
    })
    fail = true
    watcher.checkNow()
    now = 1000
    watcher.checkNow()
    expect(removed).toEqual([])
    now = 2000
    watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('ENODEV')
    now = 3000
    watcher.checkNow()
    expect(removed).toHaveLength(1)
  })

  it('reports a different drive that took the same path', () => {
    let ino = 10n
    let now = 0
    const removed: string[] = []
    const watcher = new StickWatcher({
      dataDir: '/stick',
      stat: path => ({ dev: 1n, ino: path.endsWith('key.json') ? ino + 1n : ino }),
      now: () => now,
      identityChangeThreshold: 2,
      identityChangeMinMs: 1000,
      onRemoved: (reason) => { removed.push(reason) },
    })
    ino = 99n
    watcher.checkNow()
    now = 1000
    watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('identity')
  })

  it('detects a real data folder moved away', () => {
    const root = scratch()
    const data = join(root, 'data')
    mkdirSync(data)
    writeFileSync(join(data, 'key.json'), '{}')
    const removed: string[] = []
    const watcher = new StickWatcher({
      dataDir: data,
      failureThreshold: 1,
      minFailureMs: 0,
      onRemoved: (reason) => { removed.push(reason) },
    })
    watcher.checkNow()
    expect(removed).toEqual([])
    renameSync(data, join(root, 'data-away'))
    watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('ENOENT')
  })
})
