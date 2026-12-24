/**
 * Attach state persistence (fork): atomic 0600 writes, ownership-checked
 * removal, and the synchronous exit path used by the serving process.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claimWebState, cleanupStaleWebStateTemps, isHarnessProcess, isPidAlive, isWebStateLive, parseWebInstanceState, readWebStateSync, removeWebState, removeWebStateSync, webStatePath, writeWebState, type WebInstanceState, type WebStateLivenessDeps } from '../src/state.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A temp DSH home for one test. */
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-web-state-'))
  dirs.push(dir)
  return dir
}

const record: WebInstanceState = {
  url: 'http://127.0.0.1:3080/?token=abc',
  host: '127.0.0.1',
  port: 3080,
  pid: 4242,
  startedAt: new Date(0).toISOString(),
}

describe('web attach state', () => {
  it('lives under the DSH home state directory', () => {
    expect(webStatePath('/h')).toBe(join('/h', 'state', 'web-url.json'))
  })

  it('writes atomically with owner-only permissions', async () => {
    const home = tempHome()
    await writeWebState(record, home)
    const path = webStatePath(home)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(record)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('removes only its own record', async () => {
    const home = tempHome()
    await writeWebState(record, home)
    await removeWebState(99, home)
    expect(JSON.parse(readFileSync(webStatePath(home), 'utf8')).pid).toBe(4242)
    await removeWebState(4242, home)
    expect(() => readFileSync(webStatePath(home), 'utf8')).toThrow()
  })

  it('removes synchronously only its own record', async () => {
    const home = tempHome()
    await writeWebState(record, home)
    removeWebStateSync(99, home)
    expect(JSON.parse(readFileSync(webStatePath(home), 'utf8')).pid).toBe(4242)
    removeWebStateSync(4242, home)
    expect(() => readFileSync(webStatePath(home), 'utf8')).toThrow()
  })

  it('tolerates absent and unreadable records', async () => {
    const home = tempHome()
    await expect(removeWebState(1, home)).resolves.toBeUndefined()
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(webStatePath(home), 'not json')
    await expect(removeWebState(1, home)).resolves.toBeUndefined()
    removeWebStateSync(1, home)
  })

  it('writes its record when missing and keeps an identical one', async () => {
    const home = tempHome()
    expect(await claimWebState(record, { home })).toBe('written')
    expect(readWebStateSync(home)).toEqual(record)
    expect(await claimWebState(record, { home })).toBe('kept')
  })

  it('keeps a live, answering owner and does not steal it on exit', async () => {
    const home = tempHome()
    const owner: WebInstanceState = { ...record, pid: 1111, url: 'http://127.0.0.1:3080/?token=owner' }
    const second: WebInstanceState = { ...record, pid: 2222, url: 'http://127.0.0.1:4000/?token=second', port: 4000 }
    await writeWebState(owner, home)
    const live: WebStateLivenessDeps = { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => true }
    expect(await claimWebState(second, { home, deps: live })).toBe('kept')
    expect(readWebStateSync(home)?.pid).toBe(1111)
    // The second instance's exit cleanup removes only its own pid.
    await removeWebState(second.pid, home)
    expect(readWebStateSync(home)?.pid).toBe(1111)
    // When the owner goes away, the remaining instance claims it.
    await removeWebState(owner.pid, home)
    expect(await claimWebState(second, { home, deps: live })).toBe('written')
    expect(readWebStateSync(home)?.pid).toBe(2222)
  })

  it('replaces a dead, non-answering, or pid-reused record', async () => {
    const home = tempHome()
    const stale: WebInstanceState = { ...record, pid: 3333 }
    await writeWebState(stale, home)
    const me: WebInstanceState = { ...record, pid: 4444 }
    expect(await claimWebState(me, {
      home,
      deps: { isPidAlive: () => false, isHarnessProcess: () => true, probe: async () => true },
    })).toBe('written')
    await writeWebState(stale, home)
    expect(await claimWebState(me, {
      home,
      deps: { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => false },
    })).toBe('written')
    await writeWebState(stale, home)
    expect(await claimWebState(me, {
      home,
      deps: { isPidAlive: () => true, isHarnessProcess: () => false, probe: async () => true },
    })).toBe('written')
    expect(readWebStateSync(home)?.pid).toBe(4444)
  })

  it('gives the managed service priority over an unmanaged owner', async () => {
    const home = tempHome()
    const unmanaged: WebInstanceState = { ...record, pid: 5555 }
    const managed: WebInstanceState = { ...record, pid: 6666, managed: true }
    const live: WebStateLivenessDeps = { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => true }
    await writeWebState(unmanaged, home)
    expect(await claimWebState(managed, { home, deps: live })).toBe('written')
    expect(readWebStateSync(home)).toMatchObject({ pid: 6666, managed: true })
    expect(await claimWebState(unmanaged, { home, deps: live })).toBe('kept')
    expect(readWebStateSync(home)?.pid).toBe(6666)
  })

  it('replaces an unreadable record and skips the write after shutdown starts', async () => {
    const home = tempHome()
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(webStatePath(home), 'not json')
    expect(await claimWebState(record, { home })).toBe('written')
    const next: WebInstanceState = { ...record, pid: 7777, url: 'http://127.0.0.1:3080/?token=new' }
    expect(await claimWebState(next, { home, shouldWrite: () => false })).toBe('skipped')
    expect(readWebStateSync(home)?.url).toBe(record.url)
  })

  it('cleans stale temp leftovers without touching a live writer', async () => {
    const home = tempHome()
    const dir = join(home, 'state')
    mkdirSync(dir, { recursive: true })
    const dead = join(dir, 'web-url.json.tmp.999999')
    const live = join(dir, `web-url.json.tmp.${String(process.pid)}.abc`)
    const oldUnparseable = join(dir, 'web-url.json.tmp.notes')
    writeFileSync(dead, 'x')
    writeFileSync(live, 'x')
    writeFileSync(oldUnparseable, 'x')
    const old = new Date(Date.now() - 120_000)
    utimesSync(oldUnparseable, old, old)
    const removed = await cleanupStaleWebStateTemps(home)
    expect(removed).toEqual(['web-url.json.tmp.999999', 'web-url.json.tmp.notes'])
    expect(() => readFileSync(live, 'utf8')).not.toThrow()
    expect(() => readFileSync(dead, 'utf8')).toThrow()
  })

  it('recognizes a live non-harness pid as not a harness', async () => {
    if (process.platform === 'win32') return
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    try {
      await new Promise<void>((resolve) => { child.once('spawn', () => { resolve() }) })
      expect(isHarnessProcess(child.pid as number)).toBe(false)
      expect(isHarnessProcess(process.pid)).toBe(true)
    } finally {
      child.kill('SIGKILL')
    }
  })

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a scalar', '"text"'],
    ['an empty url', JSON.stringify({ ...record, url: '' })],
    ['an empty host', JSON.stringify({ ...record, host: '' })],
    ['port zero', JSON.stringify({ ...record, port: 0 })],
    ['a fractional port', JSON.stringify({ ...record, port: 1.5 })],
    ['an oversized port', JSON.stringify({ ...record, port: 70000 })],
    ['pid zero', JSON.stringify({ ...record, pid: 0 })],
    ['a fractional pid', JSON.stringify({ ...record, pid: 1.5 })],
    ['missing startedAt', JSON.stringify({ url: record.url, host: record.host, port: record.port, pid: record.pid })],
    ['a non-boolean managed marker', JSON.stringify({ ...record, managed: 'yes' })],
  ])('rejects %s', (_label, raw) => {
    expect(parseWebInstanceState(raw)).toBeUndefined()
  })

  it('accepts managed and unmanaged records', () => {
    expect(parseWebInstanceState(JSON.stringify(record))).toEqual(record)
    expect(parseWebInstanceState(JSON.stringify({ ...record, managed: true }))).toMatchObject({ managed: true })
  })

  it('treats invalid pids as dead', () => {
    expect(isPidAlive(0)).toBe(false)
    expect(isPidAlive(-1)).toBe(false)
    expect(isPidAlive(1.5)).toBe(false)
    expect(isPidAlive(process.pid)).toBe(true)
    expect(isPidAlive(999999)).toBe(false)
  })

  it('recognizes harness command lines and rejects a dead pid', async () => {
    expect(isHarnessProcess(999999)).toBe(false)
    const variants = [
      ['apps/cli/lib/bin.js'],
      ['bin.js'],
      ['--', '--profile', 'web'],
      ['dsh'],
    ]
    for (const args of variants) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { stdio: 'ignore' })
      try {
        await new Promise<void>((resolve) => { child.once('spawn', () => { resolve() }) })
        expect(isHarnessProcess(child.pid as number)).toBe(true)
      } finally {
        child.kill('SIGKILL')
      }
    }
  })

  it('probes a real listener and falls back to http for a malformed url', async () => {
    const server = createHttpServer((_request, response) => { response.writeHead(200); response.end('ok') })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      expect(await isWebStateLive({ ...record, pid: process.pid, port, url: `http://127.0.0.1:${String(port)}/` })).toBe(true)
      expect(await isWebStateLive({ ...record, pid: process.pid, port, url: 'not a url' })).toBe(true)
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('treats a closed port and a silent listener as not answering', async () => {
    const closed = createNetServer()
    await new Promise<void>((resolve) => { closed.listen(0, '127.0.0.1', () => { resolve() }) })
    const closedPort = (closed.address() as { port: number }).port
    await new Promise<void>((resolve) => { closed.close(() => { resolve() }) })
    expect(await isWebStateLive({ ...record, pid: process.pid, port: closedPort, url: `http://127.0.0.1:${String(closedPort)}/` })).toBe(false)

    const sockets: import('node:net').Socket[] = []
    const silent = createNetServer((socket) => { sockets.push(socket) })
    await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', () => { resolve() }) })
    const silentPort = (silent.address() as { port: number }).port
    try {
      expect(await isWebStateLive({ ...record, pid: process.pid, port: silentPort, url: `http://127.0.0.1:${String(silentPort)}/` })).toBe(false)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => { silent.close(() => { resolve() }) })
    }
  })

  it('rewrites when our pid kept a stale url, host, port, or managed state', async () => {
    const home = tempHome()
    for (const changed of [
      { url: 'http://127.0.0.1:3080/?token=old' },
      { host: '127.0.0.2' },
      { port: 4000 },
      { managed: true },
    ]) {
      await writeWebState({ ...record, ...changed }, home)
      expect(await claimWebState(record, { home })).toBe('written')
      expect(readWebStateSync(home)).toEqual(record)
    }
  })

  it('replaces a stale lock file and removes an old live lock', async () => {
    const home = tempHome()
    const lock = `${webStatePath(home)}.lock`
    mkdirSync(join(home, 'state'), { recursive: true })
    for (const contents of ['999999 dead\n', 'abc\n', '0\n']) {
      writeFileSync(lock, contents)
      expect(await claimWebState(record, { home })).toBe('written')
      expect(readWebStateSync(home)).toEqual(record)
      rmSync(webStatePath(home))
    }
    writeFileSync(lock, `${String(process.pid)} live\n`)
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    expect(await claimWebState(record, { home })).toBe('written')
  })

  it('fails when another claim holds the lock too long', async () => {
    const home = tempHome()
    const lock = `${webStatePath(home)}.lock`
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(lock, `${String(process.pid)} held\n`)
    await expect(claimWebState(record, { home })).rejects.toThrow(/lock is busy/u)
  })

  it('cleans up its temp file when the atomic replace fails', async () => {
    const home = tempHome()
    const stateDir = join(home, 'state')
    mkdirSync(join(stateDir, 'web-url.json'), { recursive: true })
    await expect(writeWebState(record, home)).rejects.toThrow()
    const names = (await import('node:fs')).readdirSync(stateDir)
    expect(names.filter(name => name.startsWith('web-url.json.tmp.'))).toEqual([])
  })

  it('tolerates a missing state directory and fresh unparseable temp files', async () => {
    const home = tempHome()
    expect(await cleanupStaleWebStateTemps(home)).toEqual([])
    mkdirSync(join(home, 'state'), { recursive: true })
    writeFileSync(join(home, 'state', 'keep.txt'), 'x')
    writeFileSync(join(home, 'state', 'web-url.json.tmp.fresh'), 'x')
    expect(await cleanupStaleWebStateTemps(home)).toEqual([])
  })
})
