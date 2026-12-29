/**
 * Attach state persistence (fork): atomic 0600 writes, ownership-checked
 * removal, and the synchronous exit path used by the serving process.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkWebStateOwner, checkWebStateProcess, claimWebState, cleanupStaleWebStateTemps, isHarnessCommandLine, isHarnessProcess, isManagedServiceProcess, isPidAlive, isWebStateLive, isWebStateProcessLive, loopbackProbeHost, parseWebInstanceState, readWebStateSync, removeWebState, removeWebStateSync, resetWebStateLivenessState, webStatePath, writeWebState, type WebInstanceState, type WebStateLivenessDeps } from '../src/state.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  resetWebStateLivenessState()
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
    expect((JSON.parse(readFileSync(webStatePath(home), 'utf8')) as { pid?: number }).pid).toBe(4242)
    await removeWebState(4242, home)
    expect(() => readFileSync(webStatePath(home), 'utf8')).toThrow()
  })

  it('removes synchronously only its own record', async () => {
    const home = tempHome()
    await writeWebState(record, home)
    removeWebStateSync(99, home)
    expect((JSON.parse(readFileSync(webStatePath(home), 'utf8')) as { pid?: number }).pid).toBe(4242)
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
    const unresponsive: WebStateLivenessDeps = { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => false }
    expect(await claimWebState(me, { home, deps: unresponsive })).toBe('kept')
    expect(await claimWebState(me, { home, deps: unresponsive })).toBe('kept')
    expect(await claimWebState(me, { home, deps: unresponsive })).toBe('written')
    expect(readWebStateSync(home)?.pid).toBe(4444)
    await writeWebState(stale, home)
    resetWebStateLivenessState()
    expect(await claimWebState(me, {
      home,
      deps: { isPidAlive: () => true, isHarnessProcess: () => false, probe: async () => true },
    })).toBe('written')
    expect(readWebStateSync(home)?.pid).toBe(4444)
  })

  it('replaces a stick record written on another PC identity even when its PID exists here', async () => {
    const home = tempHome()
    const previous = process.env.DSH_STICK_PC_IDENTITY
    process.env.DSH_STICK_PC_IDENTITY = 'pc-A'
    try {
      const foreign: WebInstanceState = { ...record, pid: 3333, machine: 'pc-B' }
      await writeWebState(foreign, home)
      const me: WebInstanceState = { ...record, pid: 4444, machine: 'pc-A' }
      const live: WebStateLivenessDeps = { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => true }
      expect(await isWebStateLive(foreign, live)).toBe(false)
      expect(await claimWebState(me, { home, deps: live })).toBe('written')
      expect(readWebStateSync(home)?.pid).toBe(4444)
    } finally {
      if (previous === undefined) delete process.env.DSH_STICK_PC_IDENTITY
      else process.env.DSH_STICK_PC_IDENTITY = previous
    }
  })

  it('keeps the old attach-state rule for a normal install', async () => {
    const home = tempHome()
    const previous = process.env.DSH_STICK_PC_IDENTITY
    delete process.env.DSH_STICK_PC_IDENTITY
    try {
      const foreign: WebInstanceState = { ...record, pid: 3333, machine: 'pc-B' }
      await writeWebState(foreign, home)
      const live: WebStateLivenessDeps = { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => true }
      expect(await isWebStateLive(foreign, live)).toBe(true)
    } finally {
      if (previous !== undefined) process.env.DSH_STICK_PC_IDENTITY = previous
    }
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
      expect(await isHarnessProcess(child.pid as number, { cacheKey: `child:${String(child.pid)}` })).toBe(false)
      expect(await isHarnessProcess(process.pid)).toBe(true)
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
    expect(await isHarnessProcess(999999)).toBe(false)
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
        expect(await isHarnessProcess(child.pid as number, { cacheKey: `variant:${String(child.pid)}` })).toBe(true)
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

  it('replaces a stick lock record from another PC identity but keeps a normal install lock', async () => {
    const home = tempHome()
    const lock = `${webStatePath(home)}.lock`
    mkdirSync(join(home, 'state'), { recursive: true })
    const previous = process.env.DSH_STICK_PC_IDENTITY
    try {
      process.env.DSH_STICK_PC_IDENTITY = 'pc-A'
      writeFileSync(lock, `${String(process.ppid)} nonce pc-B\n`)
      expect(await claimWebState(record, { home })).toBe('written')
      rmSync(webStatePath(home))
      delete process.env.DSH_STICK_PC_IDENTITY
      writeFileSync(lock, `${String(process.ppid)} nonce pc-B\n`)
      await expect(claimWebState(record, { home })).rejects.toThrow(/lock is busy/u)
    } finally {
      if (previous === undefined) delete process.env.DSH_STICK_PC_IDENTITY
      else process.env.DSH_STICK_PC_IDENTITY = previous
    }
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

  it('keeps a slow live Harness owner across one or two failed probes', async () => {
    const home = tempHome()
    const owner: WebInstanceState = { ...record, pid: 1111 }
    const claimant: WebInstanceState = { ...record, pid: 2222 }
    await writeWebState(owner, home)
    const slow: WebStateLivenessDeps = { isPidAlive: () => true, isHarnessProcess: () => true, probe: async () => false }
    expect(await claimWebState(claimant, { home, deps: slow })).toBe('kept')
    expect(await claimWebState(claimant, { home, deps: slow })).toBe('kept')
    expect(readWebStateSync(home)?.pid).toBe(1111)
    // A successful probe resets the failure streak.
    const healthy: WebStateLivenessDeps = { ...slow, probe: async () => true }
    expect(await claimWebState(claimant, { home, deps: healthy })).toBe('kept')
    expect(await claimWebState(claimant, { home, deps: slow })).toBe('kept')
    expect(await claimWebState(claimant, { home, deps: slow })).toBe('kept')
    expect(readWebStateSync(home)?.pid).toBe(1111)
  })

  it('replaces a sustained-unresponsive Harness only once and blocks unmanaged ping-pong', async () => {
    const home = tempHome()
    const first: WebInstanceState = { ...record, pid: 1111 }
    const second: WebInstanceState = { ...record, pid: 2222 }
    await writeWebState(first, home)
    let now = 1_000
    const slow: WebStateLivenessDeps = {
      isPidAlive: () => true,
      isHarnessProcess: () => true,
      probe: async () => false,
      now: () => now,
    }
    expect(await claimWebState(second, { home, deps: slow })).toBe('kept')
    expect(await claimWebState(second, { home, deps: slow })).toBe('kept')
    expect(await claimWebState(second, { home, deps: slow })).toBe('written')
    expect(readWebStateSync(home)?.pid).toBe(2222)
    // The previous owner cannot immediately swap it back while the new owner is slow.
    for (let check = 0; check < 4; check += 1) {
      expect(await claimWebState(first, { home, deps: slow })).toBe('kept')
    }
    expect(readWebStateSync(home)?.pid).toBe(2222)
    // A dead current owner is still replaced immediately.
    now += 60_000
    await writeWebState({ ...second, pid: 999999 }, home)
    expect(await claimWebState(first, {
      home,
      deps: { ...slow, isPidAlive: pid => pid !== 999999 },
    })).toBe('written')
    expect(readWebStateSync(home)?.pid).toBe(1111)
  })

  it('writes nothing on an idle tick when the record is already ours', async () => {
    const home = tempHome()
    await writeWebState(record, home)
    const stateDir = join(home, 'state')
    const before = statSync(stateDir).mtimeMs
    const entries = readdirSync(stateDir).sort()
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(await claimWebState(record, { home })).toBe('kept')
    expect(readdirSync(stateDir).sort()).toEqual(entries)
    expect(existsSync(`${webStatePath(home)}.lock`)).toBe(false)
    expect(statSync(stateDir).mtimeMs).toBe(before)
  })

  it('detects the managed service from the platform environment without unit edits', () => {
    expect(isManagedServiceProcess({ platform: 'linux', env: { SYSTEMD_EXEC_PID: '100' }, pid: 100, ppid: 1 })).toBe(true)
    expect(isManagedServiceProcess({ platform: 'linux', env: { SYSTEMD_EXEC_PID: '100' }, pid: 101, ppid: 100 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'linux', env: {}, pid: 100, ppid: 1 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'darwin', env: { XPC_SERVICE_NAME: 'com.enpoi.dsh-web' }, pid: 200, ppid: 1 })).toBe(true)
    expect(isManagedServiceProcess({ platform: 'darwin', env: { XPC_SERVICE_NAME: 'com.enpoi.dsh-web' }, pid: 201, ppid: 200 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'darwin', env: { XPC_SERVICE_NAME: '0' }, pid: 200, ppid: 1 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'darwin', env: {}, pid: 200, ppid: 1 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'win32', env: { DSH_WEB_MANAGED: '1', DSH_WEB_SUPERVISOR_PID: '300' }, pid: 301, ppid: 300 })).toBe(true)
    expect(isManagedServiceProcess({ platform: 'win32', env: { DSH_WEB_MANAGED: '1', DSH_WEB_SUPERVISOR_PID: '300' }, pid: 302, ppid: 301 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'win32', env: { DSH_WEB_MANAGED: '1' }, pid: 301, ppid: 300 })).toBe(false)
    expect(isManagedServiceProcess({ platform: 'freebsd', env: {}, pid: 1, ppid: 1 })).toBe(false)
  })

  it('caches the harness process check per pid and record', async () => {
    const recordA: WebInstanceState = { ...record, pid: 4242 }
    let now = 1_000
    let reads = 0
    const deps = {
      isPidAlive: () => true,
      readCommandLine: async () => { reads += 1; return 'node apps/cli/lib/bin.js web' },
      now: () => now,
      cacheKey: 'record-a',
    }
    expect((await checkWebStateOwner(recordA, { ...deps, probe: async () => true })).harness).toBe(true)
    expect((await checkWebStateOwner(recordA, { ...deps, probe: async () => true })).harness).toBe(true)
    expect(reads).toBe(1)
    now += 20_000
    await checkWebStateOwner(recordA, { ...deps, probe: async () => true })
    expect(reads).toBe(2)
  })

  it('probes wildcard bind addresses through loopback', async () => {
    expect(loopbackProbeHost('0.0.0.0')).toBe('127.0.0.1')
    expect(loopbackProbeHost('::')).toBe('::1')
    expect(loopbackProbeHost('127.0.0.2')).toBe('127.0.0.2')
    const server = createHttpServer((_request, response) => { response.writeHead(200); response.end('ok') })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    try {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      expect(await isWebStateLive({
        ...record, pid: process.pid, host: '0.0.0.0', port, url: `http://0.0.0.0:${String(port)}/`,
      })).toBe(true)
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it('uses asynchronous platform probes with realistic timeouts and a default cache key', async () => {
    if (process.platform === 'win32') return
    const bin = tempHome()
    const powershell = join(bin, 'powershell.exe')
    const ps = join(bin, 'ps')
    const argsFile = join(bin, 'powershell-args.txt')
    const envFile = join(bin, 'powershell-env.txt')
    writeFileSync(powershell, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf '%s' "$LOCALAPPDATA" > "${envFile}"\necho "node apps/cli/lib/bin.js web"\n`)
    writeFileSync(ps, '#!/bin/sh\necho "node --profile web"\n')
    const oldPath = process.env.PATH
    const oldLocalAppData = process.env.LOCALAPPDATA
    const stickLocalAppData = join(bin, 'stick-temp', 'local-app-data')
    process.env.PATH = `${bin}:${oldPath ?? ''}`
    process.env.LOCALAPPDATA = stickLocalAppData
    try {
      chmodSync(powershell, 0o755)
      chmodSync(ps, 0o755)
      expect(await isHarnessProcess(4242, { platform: 'win32', isPidAlive: () => true, cacheKey: 'win-ok' })).toBe(true)
      // The Windows probe is PowerShell with the fixed query, and its
      // LOCALAPPDATA is redirected to a temporary cache folder so its
      // startup-profile cache never lands in the PC user's folder.
      expect(readFileSync(argsFile, 'utf8')).toContain('-NoProfile')
      expect(readFileSync(argsFile, 'utf8')).toContain('Win32_Process WHERE ProcessId=4242')
      const probeLocalAppData = readFileSync(envFile, 'utf8')
      expect(probeLocalAppData).not.toBe(stickLocalAppData)
      expect(probeLocalAppData.endsWith(join('dsh-powershell-cache'))).toBe(true)
      expect(await isHarnessProcess(4243, { platform: 'darwin', isPidAlive: () => true, cacheKey: 'mac-ok' })).toBe(true)
      // No cache key: the pid itself is the cache identity.
      expect(await isHarnessProcess(4244, { platform: 'darwin', isPidAlive: () => true, readCommandLine: async () => 'node apps/cli/lib/bin.js' })).toBe(true)
      writeFileSync(powershell, '#!/bin/sh\nexit 0\n')
      expect(await isHarnessProcess(4245, { platform: 'win32', isPidAlive: () => true, cacheKey: 'win-empty' })).toBe(true)
      writeFileSync(powershell, '#!/bin/sh\nexit 1\n')
      expect(await isHarnessProcess(4246, { platform: 'win32', isPidAlive: () => true, cacheKey: 'win-fail' })).toBe(true)
      expect(await isHarnessProcess(2000000000, { platform: 'freebsd', isPidAlive: () => true, cacheKey: 'other-os', readCommandLine: undefined })).toBe(true)
      expect(await isHarnessProcess(2000000001, { platform: 'linux', isPidAlive: () => true, cacheKey: 'linux-missing', readCommandLine: async () => undefined })).toBe(true)
    } finally {
      process.env.PATH = oldPath
      if (oldLocalAppData === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = oldLocalAppData
    }
  })

  it('checks the Harness process without probing its listener', async () => {
    let probed = 0
    const deps: WebStateLivenessDeps = {
      isPidAlive: () => true,
      isHarnessProcess: () => true,
      probe: async () => { probed += 1; return false },
      cacheKey: 'process-only',
    }
    expect(await isWebStateProcessLive(record, deps)).toBe(true)
    expect(await checkWebStateProcess(record, deps)).toEqual({ pidAlive: true, harness: true })
    expect(probed).toBe(0)
    expect(await isWebStateProcessLive(record, { isPidAlive: () => false })).toBe(false)
    expect(await isWebStateProcessLive(record, { isPidAlive: () => true, isHarnessProcess: () => false })).toBe(false)
  })

  it('recognizes desktop hosts and rejects unrelated node/python programs', () => {
    expect(isHarnessCommandLine('/opt/Enpoi/resources/node --expose-internals /opt/Enpoi/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js /runtime /project')).toBe(true)
    expect(isHarnessCommandLine('C:\\Users\\me\\Programs\\Enpoi\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js status')).toBe(true)
    expect(isHarnessCommandLine('/repo/node_modules/electron/dist/electron --expose-internals /repo/apps/desktop-host/lib/index.js /runtime /project')).toBe(true)
    expect(isHarnessCommandLine('/usr/bin/node /home/me/scripts/server.js')).toBe(false)
    expect(isHarnessCommandLine('/usr/bin/python3 /home/me/scripts/worker.py bin.js')).toBe(false)
  })
})
