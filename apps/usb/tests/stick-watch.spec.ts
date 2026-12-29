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

function watcherFor(options: {
  stat: (path: string) => StickStat | Promise<StickStat>
  readKey?: (path: string) => string | Promise<string>
  now?: () => number
  failureThreshold?: number
  minFailureMs?: number
  identityChangeThreshold?: number
  identityChangeMinMs?: number
  timeoutMs?: number
  timeoutThreshold?: number
  timeoutMinMs?: number
  startTimeoutMs?: number
  onRemoved: (reason: string) => void
}): StickWatcher {
  return new StickWatcher({
    dataDir: '/stick',
    stat: options.stat,
    readKey: options.readKey ?? (() => 'key-A'),
    now: options.now ?? (() => 0),
    failureThreshold: options.failureThreshold ?? 3,
    minFailureMs: options.minFailureMs ?? 2000,
    identityChangeThreshold: options.identityChangeThreshold ?? 2,
    identityChangeMinMs: options.identityChangeMinMs ?? 1000,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.timeoutThreshold === undefined ? {} : { timeoutThreshold: options.timeoutThreshold }),
    ...(options.timeoutMinMs === undefined ? {} : { timeoutMinMs: options.timeoutMinMs }),
    ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
    onRemoved: options.onRemoved,
  })
}

describe('stick removal watcher', () => {
  it('recognises the error codes a vanished volume reports', () => {
    for (const code of ['ENOENT', 'ENODEV', 'ENXIO', 'EIO', 'ENOTDIR', 'EACCES', 'EPERM', 'EBADF', 'EINVAL']) {
      expect(isRemovalError(errno(code)), code).toBe(true)
    }
    expect(isRemovalError(errno('EMFILE'))).toBe(false)
    expect(isRemovalError(new Error('no code'))).toBe(false)
  })

  it('captures the data folder and key file identity', async () => {
    const dir = scratch()
    writeFileSync(join(dir, 'key.json'), '{"key":"A"}')
    const identity = await captureStickIdentity(dir)
    expect(identity.dev).toBeTypeOf('bigint')
    expect(identity.ino).toBeTypeOf('bigint')
    expect(identity.keyIno).not.toBe(identity.ino)
    expect(identity.keyContent).toBe('{"key":"A"}')
  })

  it('does not end a healthy session on a short I/O hiccup', async () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let fail = false
    const removed: string[] = []
    const watcher = watcherFor({
      stat: (path) => {
        if (fail) throw errno('EIO')
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    await watcher.checkNow()
    fail = true
    await watcher.checkNow()
    now = 1000
    await watcher.checkNow()
    fail = false
    now = 2000
    await watcher.checkNow()
    expect(removed).toEqual([])
  })

  it('reports removal after the threshold and minimum window', async () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let fail = false
    const removed: string[] = []
    const watcher = watcherFor({
      stat: (path) => {
        if (fail) throw errno('ENODEV')
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    fail = true
    await watcher.checkNow()
    now = 1000
    await watcher.checkNow()
    expect(removed).toEqual([])
    now = 2000
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('ENODEV')
    now = 3000
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
  })

  it('reports a different drive that took the same path', async () => {
    let ino = 10n
    let now = 0
    let content = 'key-A'
    const removed: string[] = []
    const watcher = watcherFor({
      stat: path => ({ dev: 1n, ino: path.endsWith('key.json') ? ino + 1n : ino }),
      readKey: () => content,
      now: () => now,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    ino = 99n
    content = 'key-B'
    await watcher.checkNow()
    now = 1000
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('identity')
  })

  it('keeps a healthy session when only the inode number changes', async () => {
    let ino = 10n
    let now = 0
    const removed: string[] = []
    const watcher = watcherFor({
      stat: path => ({ dev: 1n, ino: path.endsWith('key.json') ? ino + 1n : ino }),
      readKey: () => 'key-A',
      now: () => now,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    ino = 99n
    await watcher.checkNow()
    now = 1000
    await watcher.checkNow()
    now = 2000
    await watcher.checkNow()
    expect(removed).toEqual([])
  })

  it('treats timeouts slowly and separately from hard errors', async () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let hang = false
    const removed: string[] = []
    const watcher = watcherFor({
      stat: (path) => {
        if (hang) return new Promise<StickStat>(() => {})
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      timeoutMs: 20,
      failureThreshold: 1,
      minFailureMs: 0,
      timeoutThreshold: 3,
      timeoutMinMs: 1000,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    hang = true
    await watcher.checkNow()
    now = 500
    await watcher.checkNow()
    expect(removed).toEqual([])
    now = 1000
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('timed out')
  })

  it('uses a generous limit for the initial identity capture', async () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    const delay = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 30) })
    const removed: string[] = []
    const watcher = watcherFor({
      stat: async (path) => {
        await delay()
        return path.endsWith('key.json') ? key : folder
      },
      readKey: async () => {
        await delay()
        return 'key-A'
      },
      timeoutMs: 50,
      startTimeoutMs: 500,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    expect(removed).toEqual([])
  })

  it('detects a real data folder moved away', async () => {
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
    await watcher.start()
    watcher.stop()
    await watcher.checkNow()
    expect(removed).toEqual([])
    renameSync(data, join(root, 'data-away'))
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('ENOENT')
  })

  it('treats a stat delayed past the limit like a saturated thread pool', async () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let slow = false
    const removed: string[] = []
    const watcher = watcherFor({
      stat: async (path) => {
        if (slow) await new Promise((resolve) => { setTimeout(resolve, 60) })
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      timeoutMs: 20,
      failureThreshold: 1,
      minFailureMs: 0,
      timeoutThreshold: 3,
      timeoutMinMs: 1000,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    slow = true
    await watcher.checkNow()
    now = 500
    await watcher.checkNow()
    expect(removed).toEqual([])
    now = 1000
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('timed out')
  })

  it('waits about 30 s of timeouts by default before reporting removal', async () => {
    const folder: StickStat = { dev: 1n, ino: 10n }
    const key: StickStat = { dev: 1n, ino: 11n }
    let now = 0
    let hang = false
    const removed: string[] = []
    const watcher = watcherFor({
      stat: (path) => {
        if (hang) return new Promise<StickStat>(() => {})
        return path.endsWith('key.json') ? key : folder
      },
      now: () => now,
      timeoutMs: 10,
      onRemoved: (reason) => { removed.push(reason) },
    })
    await watcher.start()
    watcher.stop()
    hang = true
    await watcher.checkNow()
    now = 10_000
    await watcher.checkNow()
    now = 29_999
    await watcher.checkNow()
    expect(removed).toEqual([])
    now = 30_000
    await watcher.checkNow()
    expect(removed).toHaveLength(1)
    expect(removed[0]).toContain('timed out')
  })
})
