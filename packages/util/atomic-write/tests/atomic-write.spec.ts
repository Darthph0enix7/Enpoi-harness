import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FileLockError, filesystemKeepsPrivateModes, linkOrCopyNewFile, publishNewFile, withFileLock, writeFileAtomic,
} from '../src/index.ts'

const state = vi.hoisted(() => ({
  afterClaim: undefined as ((claim: string) => Promise<void>) | undefined,
  claimFailure: undefined as string | undefined,
  claimRemovalFails: false,
  lockRemovalFails: false,
  lockPermissionFailures: 0,
  lockLinkFailures: [] as string[],
  everyLinkFailure: undefined as string | undefined,
  exclusiveCreateFailures: 0,
  releaseLockBeforeProbe: false,
  renameAttempts: 0,
  renameFailures: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: (async (...args: Parameters<typeof actual.rename>) => {
      state.renameAttempts += 1
      const code = state.renameFailures.shift()
      if (code !== undefined) {
        if (code === 'NO_CODE') throw new Error('injected rename failure without a code')
        throw Object.assign(new Error(`${code}: injected rename failure`), { code })
      }
      return actual.rename(...args)
    }),
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      if (state.claimRemovalFails && String(args[0]).includes('.lock.takeover-')) {
        throw Object.assign(new Error('EBUSY: injected claim removal failure'), { code: 'EBUSY' })
      }
      if (state.lockRemovalFails && String(args[0]).endsWith('.lock')) {
        throw Object.assign(new Error('EBUSY: injected lock removal failure'), { code: 'EBUSY' })
      }
      return actual.rm(...args)
    }),
    writeFile: (async (path: unknown, ...rest: never[]) => {
      if (String(path).includes('.lock.takeover-')) {
        if (state.claimFailure !== undefined) {
          throw Object.assign(new Error(`${state.claimFailure}: injected claim failure`), { code: state.claimFailure })
        }
        await (actual.writeFile as (path: unknown, ...args: never[]) => Promise<void>)(path, ...rest)
        await state.afterClaim?.(String(path))
        return
      }
      return (actual.writeFile as (path: unknown, ...args: never[]) => Promise<void>)(path, ...rest)
    }) as typeof actual.writeFile,
    // The lock is published by hard-linking a fully written temp, so the
    // Windows permission-decision tests inject their EPERM at that link.
    link: (async (existing: unknown, path: unknown) => {
      if (state.everyLinkFailure !== undefined) {
        throw Object.assign(new Error(`${state.everyLinkFailure}: injected link failure`), { code: state.everyLinkFailure })
      }
      if (state.lockPermissionFailures > 0 && String(path).endsWith('.lock')) {
        state.lockPermissionFailures -= 1
        if (state.releaseLockBeforeProbe) await actual.rm(String(path))
        throw Object.assign(new Error('EPERM: injected link failure'), { code: 'EPERM' })
      }
      if (state.lockLinkFailures.length > 0 && String(path).endsWith('.lock')) {
        const code = state.lockLinkFailures.shift() as string
        throw Object.assign(new Error(`${code}: injected link failure`), { code })
      }
      return actual.link(existing as string, path as string)
    }) as typeof actual.link,
    open: (async (path: unknown, ...rest: never[]) => {
      if (state.exclusiveCreateFailures > 0 && String(path).endsWith('.lock')) {
        state.exclusiveCreateFailures -= 1
        throw Object.assign(new Error('EPERM: injected exclusive-create failure'), { code: 'EPERM' })
      }
      return (actual.open as (path: unknown, ...args: never[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.open,
  }
})

const scratchDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  state.afterClaim = undefined
  state.claimFailure = undefined
  state.claimRemovalFails = false
  state.lockRemovalFails = false
  state.lockPermissionFailures = 0
  state.lockLinkFailures.length = 0
  state.everyLinkFailure = undefined
  state.exclusiveCreateFailures = 0
  state.releaseLockBeforeProbe = false
  state.renameAttempts = 0
  state.renameFailures.length = 0
  await Promise.all(scratchDirs.splice(0).map(dir => rm(dir, {
    force: true,
    maxRetries: 10,
    recursive: true,
    retryDelay: 20,
  })))
})

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-atomic-write-'))
  scratchDirs.push(dir)
  return dir
}

/**
 * A PID the probe reports as absent. A real exited PID can be reissued while
 * the test runs, which Windows does almost at once.
 */
const EXITED_PID = 2_000_000_000

/** Make the signal probe report `pids` as absent, `responses` times each when given. */
function probeExited(pids: readonly number[] = [EXITED_PID], responses = Infinity): void {
  const kill = process.kill.bind(process)
  let remaining = responses
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (!pids.includes(target)) return kill(target, signal)
    if (remaining <= 0) return true
    remaining -= 1
    throw Object.assign(new Error('ESRCH: injected'), { code: 'ESRCH' })
  })
}

/** The legacy lock record a holder writes (no nonce). */
function record(pid: number): string {
  return `${String(pid)}\n`
}

/** The pattern a current lock record this process wrote matches. */
function selfRecord(): RegExp {
  return new RegExp(`^${process.pid} [0-9a-f]{32}\\n$`)
}

/** Resolve once the lockfile exists, so contention is measured against a held lock. */
async function waitForLock(lockPath: string): Promise<void> {
  for (;;) {
    try {
      await stat(lockPath)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
}

describe('writeFileAtomic', () => {
  it('preserves non-UTF-8 binary content during atomic replacement', async () => {
    const path = join(await scratch(), 'native-helper')
    const bytes = new Uint8Array([0, 255, 128, 0xcf, 0xfa, 0xed, 0xfe])
    await writeFileAtomic(path, bytes, { mode: 0o700 })
    expect(await readFile(path)).toEqual(Buffer.from(bytes))
  })

  it('creates the file and its parents with exactly the stated mode', async () => {
    const dir = await scratch()
    const target = join(dir, 'nested', 'deep', 'doc.yaml')
    await writeFileAtomic(target, 'a: 1\n', { dirMode: 0o700, mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('a: 1\n')
    if (process.platform !== 'win32') {
      expect((await stat(dirname(target))).mode & 0o777).toBe(0o700)
      expect((await stat(target)).mode & 0o777).toBe(0o600)
    }
  })

  it('replaces existing content and narrows a wider-permission file to the stated mode', async () => {
    const dir = await scratch()
    const target = join(dir, 'doc.yaml')
    await writeFile(target, 'old', { mode: 0o644 })
    await writeFileAtomic(target, 'new', { mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('new')
    if (process.platform !== 'win32') expect((await stat(target)).mode & 0o777).toBe(0o600)
  })

  it('replaces a symlinked target itself without writing through to the referent', async () => {
    const dir = await scratch()
    const victim = join(dir, 'victim')
    await writeFile(victim, 'victim-content')
    const target = join(dir, 'doc.yaml')
    await symlink(victim, target)
    await writeFileAtomic(target, 'replaced', { mode: 0o600 })
    expect((await lstat(target)).isSymbolicLink()).toBe(false)
    expect(await readFile(target, 'utf8')).toBe('replaced')
    expect(await readFile(victim, 'utf8')).toBe('victim-content')
  })

  it('retries transient Windows rename interference and commits the replacement', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.useFakeTimers()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(target, 'old')
    state.renameFailures.push('EACCES', 'EBUSY', 'EPERM')

    const replacement = writeFileAtomic(target, 'new', { mode: 0o600 })
    await vi.waitFor(() => { expect(state.renameAttempts).toBeGreaterThan(0) })
    await vi.runAllTimersAsync()
    await replacement

    expect(state.renameAttempts).toBe(4)
    expect(await readFile(target, 'utf8')).toBe('new')
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })

  it('leaves no temp sibling after bounded Windows rename retries expire', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.useFakeTimers()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(target, 'old')
    state.renameFailures.push(...Array.from({ length: 9 }, () => 'EPERM'))

    const replacement = writeFileAtomic(target, 'new', { mode: 0o600 })
    await vi.waitFor(() => { expect(state.renameAttempts).toBeGreaterThan(0) })
    await vi.runAllTimersAsync()
    await expect(replacement).rejects.toMatchObject({ code: 'EPERM' })

    expect(state.renameAttempts).toBe(9)
    expect(await readFile(target, 'utf8')).toBe('old')
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })

  it('does not retry a Windows rename failure without a transient code', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const dir = await scratch()
    const target = join(dir, 'document')
    state.renameFailures.push('NO_CODE')

    await expect(writeFileAtomic(target, 'new', { mode: 0o600 })).rejects.toThrow(/without a code/)
    expect(state.renameAttempts).toBe(1)
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })

  it('does not retry rename permission failures outside Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    const dir = await scratch()
    const target = join(dir, 'document')
    state.renameFailures.push('EPERM')

    await expect(writeFileAtomic(target, 'new', { mode: 0o600 })).rejects.toMatchObject({ code: 'EPERM' })
    expect(state.renameAttempts).toBe(1)
  })
})

describe('withFileLock', () => {
  it('cancels a waiting writer without releasing the current holder', async () => {
    const target = join(await scratch(), 'document')
    const release: PromiseWithResolvers<void> = Promise.withResolvers()
    const entered: PromiseWithResolvers<void> = Promise.withResolvers()
    const holder = withFileLock(target, async () => { entered.resolve(); await release.promise })
    await entered.promise
    const controller = new AbortController()
    const operation = vi.fn(async () => {})
    try {
      const waiter = withFileLock(target, operation, { waitMs: 10_000, signal: controller.signal })
      const rejected = expect(waiter).rejects.toThrow()
      controller.abort()
      await rejected
      expect(operation).not.toHaveBeenCalled()
      expect(await readFile(`${target}.lock`, 'utf8')).toMatch(selfRecord())
      await expect(withFileLock(target, operation, { signal: controller.signal })).rejects.toThrow()
    } finally { release.resolve(); await holder }
    await expect(stat(`${target}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retries EPERM only when the lock path currently exists', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, 'holder\n')
    const release = setTimeout(() => { void rm(lockPath, { force: true }) }, 50)
    state.lockPermissionFailures = 1
    let called = false

    try {
      await withFileLock(target, async () => { called = true })
    } finally {
      clearTimeout(release)
    }
    expect(called).toBe(true)
  })

  it.each(['win32', 'linux'] as const)('preserves persistent EPERM on %s when no lock path exists', async (platform) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    const dir = await scratch()
    const operation = vi.fn(async () => {})
    state.lockPermissionFailures = 2
    state.exclusiveCreateFailures = 2

    await expect(withFileLock(join(dir, 'document'), operation)).rejects.toMatchObject({ code: 'EPERM' })
    expect(operation).not.toHaveBeenCalled()
  })

  it.each(['EPERM', 'ENOSYS', 'EXDEV', 'ENOTSUP'] as const)('falls back to exclusive create when link fails with %s', async (code) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    state.lockLinkFailures = [code]
    const result = await withFileLock(target, async () => {
      const body = await readFile(`${target}.lock`, 'utf8')
      expect(body).toMatch(selfRecord())
      return 'acquired'
    }, { waitMs: 0 })
    expect(result).toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('preserves contention and stale reclaim through the exclusive-create fallback', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, record(EXITED_PID))
    state.lockLinkFailures = ['ENOSYS', 'ENOSYS']
    await expect(withFileLock(target, async () => 'reclaimed', { waitMs: 0 })).resolves.toBe('reclaimed')

    // A live holder under fallback is still contention (EEXIST from wx).
    const holder = withFileLock(target, () => new Promise<void>((resolve) => {
      setTimeout(resolve, 30)
    }), { waitMs: 0 })
    // Wait for the holder's lock file, then contend with fallback active.
    const deadline = Date.now() + 1000
    for (;;) {
      try {
        await stat(lockPath)
        break
      } catch {
        if (Date.now() >= deadline) throw new Error('holder lock never appeared')
        await new Promise(resolve => setTimeout(resolve, 5))
      }
    }
    state.lockLinkFailures = ['ENOSYS']
    await expect(withFileLock(target, async () => 'no', { waitMs: 0 })).rejects.toBeInstanceOf(FileLockError)
    await expect(holder).resolves.toBeUndefined()
  })

  it('acquires the Windows lock when its holder releases before the contention probe', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')
    state.lockPermissionFailures = 1
    state.releaseLockBeforeProbe = true
    const operation = vi.fn(async () => 'acquired')

    await expect(withFileLock(target, operation)).resolves.toBe('acquired')
    expect(operation).toHaveBeenCalledOnce()
    expect(await readdir(dir)).toEqual([])
  })

  it('rejects an invalid parent hierarchy before running the operation', async () => {
    const dir = await scratch()
    const parent = join(dir, 'not-a-directory')
    await writeFile(parent, 'occupied')
    let called = false

    await expect(withFileLock(join(parent, 'document'), async () => {
      called = true
    })).rejects.toThrow(/ENOENT|ENOTDIR|not a directory/i)
    expect(called).toBe(false)
  })

  it('takes over a lock whose holder exited', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))

    await expect(withFileLock(target, async () => await readFile(`${target}.lock`, 'utf8'), { waitMs: 0 }))
      .resolves.toMatch(selfRecord())
    expect(await readdir(dir)).toEqual([])
  })

  it('takes over a stick lock record from another PC identity even when its PID exists here', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const previous = process.env.DSH_STICK_PC_IDENTITY
    process.env.DSH_STICK_PC_IDENTITY = 'pc-A'
    try {
      // The same PID is alive here (our parent), but the record names another PC.
      await writeFile(`${target}.lock`, `${process.ppid} ${'a'.repeat(32)} pc-B\n`)
      await expect(withFileLock(target, async () => await readFile(`${target}.lock`, 'utf8'), { waitMs: 0 }))
        .resolves.toMatch(new RegExp(`^${process.pid} [0-9a-f]{32} pc-A\\n$`))
    } finally {
      if (previous === undefined) delete process.env.DSH_STICK_PC_IDENTITY
      else process.env.DSH_STICK_PC_IDENTITY = previous
    }
  })

  it('keeps the old lock rule for a normal install', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const previous = process.env.DSH_STICK_PC_IDENTITY
    delete process.env.DSH_STICK_PC_IDENTITY
    try {
      // A normal install ignores the third field: a live PID keeps its lock.
      await writeFile(`${target}.lock`, `${process.ppid} ${'a'.repeat(32)} pc-B\n`)
      await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 }))
        .rejects.toThrow(/timed out waiting for the writer lock/)
    } finally {
      if (previous !== undefined) process.env.DSH_STICK_PC_IDENTITY = previous
    }
  })

  it('writes the explicit stick identity into the lock record only on the stick', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const previous = process.env.DSH_STICK_PC_IDENTITY
    process.env.DSH_STICK_PC_IDENTITY = 'pc-A'
    try {
      let held = ''
      await withFileLock(target, async () => { held = await readFile(`${target}.lock`, 'utf8') })
      expect(held).toMatch(new RegExp(`^${process.pid} [0-9a-f]{32} pc-A\\n$`))
    } finally {
      if (previous === undefined) delete process.env.DSH_STICK_PC_IDENTITY
      else process.env.DSH_STICK_PC_IDENTITY = previous
    }
  })

  // Windows reissues an exited PID almost at once, so the real probe runs on POSIX only.
  it.skipIf(process.platform === 'win32')('takes over the lock of a process that really exited', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await once(child, 'exit')
    await writeFile(`${target}.lock`, record(child.pid as number))

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
  })

  /** Back-date a lock's mtime past the incomplete-record reclaim grace. */
  async function ageLock(lockPath: string, ms = 60_000): Promise<void> {
    const when = new Date(Date.now() - ms)
    await utimes(lockPath, when, when)
  }

  it('reclaims an empty lock left between creating the lock and writing its PID', async () => {
    // A crash between the old exclusive create and the PID write left a
    // 0-byte lock that no holder would ever release. Once it is older than the
    // grace, a boot must take it over instead of failing to start.
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, '')
    await ageLock(lockPath)

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('reclaims an incomplete record older than the grace', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, '12')
    await ageLock(lockPath)

    await expect(withFileLock(target, async () => await readFile(lockPath, 'utf8'), { waitMs: 0 }))
      .resolves.toMatch(selfRecord())
    expect(await readdir(dir)).toEqual([])
  })

  it('waits for an incomplete record that is still inside the grace', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, '12')

    await expect(withFileLock(target, async () => {}, { waitMs: 50 }))
      .rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(lockPath, 'utf8')).toBe('12')
  })

  it('keeps a fresh empty lock that replaces the stale one while this contender claimed it', async () => {
    // Content equality (both empty) is not enough to remove a lock: while the
    // claimant holds the record's claim a writer can publish a new empty lock,
    // and its fresh mtime must restart the grace instead of being reclaimed.
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, '')
    await ageLock(lockPath)
    state.afterClaim = async () => {
      state.afterClaim = undefined
      await rm(lockPath)
      await writeFile(lockPath, '')
    }

    await expect(withFileLock(target, async () => {}, { waitMs: 50 }))
      .rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(lockPath, 'utf8')).toBe('')
  })

  it('admits one contender at a time when several take over the same exited holder', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    let active = 0
    let overlapped = false

    await Promise.all(Array.from({ length: 8 }, () => withFileLock(target, async () => {
      active += 1
      overlapped ||= active > 1
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
    }, { waitMs: 10_000 })))
    expect(overlapped).toBe(false)
    expect(await readdir(dir)).toEqual([])
  })

  it.each([
    ['a live holder', () => record(process.ppid)],
    ['an empty record', () => ''],
    ['an incomplete record', () => '12'],
    ['a record that is not a PID', () => 'holder\n'],
    ['a record naming a process group', () => record(0)],
    ['a record beyond the int32 range', () => '2147483648\n'],
    ['a record beyond the safe integer range', () => '99999999999999999999\n'],
  ])('waits for the lock of %s', async (_label, render) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = render()
    await writeFile(`${target}.lock`, held)
    const operation = vi.fn(async () => {})

    const waiting = withFileLock(target, operation, { waitMs: 50 })
    await expect(waiting).rejects.toThrow(/timed out waiting for the writer lock/)
    await expect(waiting).rejects.toBeInstanceOf(FileLockError)
    await expect(waiting).rejects.toMatchObject({ name: 'FileLockError', code: 'FILE_LOCK_TIMEOUT', lockPath: `${target}.lock` })
    expect(operation).not.toHaveBeenCalled()
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
  })

  it('reclaims a lock record naming this process when it holds no such lock', async () => {
    // A restart can reuse the PID a previous incarnation recorded. That record
    // names a live process (this one) but this process holds nothing at the
    // path, so it is residue and a boot must not wait on itself.
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(process.pid))

    await expect(withFileLock(target, async () => await readFile(`${target}.lock`, 'utf8'), { waitMs: 0 }))
      .resolves.toMatch(selfRecord())
    expect(await readdir(dir)).toEqual([])
  })

  it('writes a random per-process nonce into every lock record', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    let held = ''
    await withFileLock(target, async () => { held = await readFile(`${target}.lock`, 'utf8') })
    expect(held).toMatch(selfRecord())
    // The nonce differs from PID alone, so the second half is not the PID.
    expect(held.trim()).not.toBe(String(process.pid))
  })

  it('reclaims a record naming our PID under a different nonce', async () => {
    // A predecessor wrote this PID with its own nonce before this process
    // started. That is a reused PID, never our own live lock.
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, `${process.pid} ${'0'.repeat(32)}\n`)

    await expect(withFileLock(target, async () => await readFile(`${target}.lock`, 'utf8'), { waitMs: 0 }))
      .resolves.toMatch(selfRecord())
    expect(await readdir(dir)).toEqual([])
  })

  it('reclaims a record carrying our own nonce when this process holds no such lock', async () => {
    // Residue from an earlier in-process attempt in this same incarnation: the
    // nonce matches, but nothing holds the path, so it must be reclaimable.
    const dir = await scratch()
    const target = join(dir, 'document')
    let ours = ''
    await withFileLock(target, async () => { ours = await readFile(`${target}.lock`, 'utf8') })
    await writeFile(`${target}.lock`, ours)

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('still reads a legacy PID-only record', async () => {
    // Pre-nonce records remain valid for a holder that exists.
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(process.ppid))
    await expect(withFileLock(target, async () => 'acquired', { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
  })

  it('runs a re-entrant acquisition under the lock its call chain already holds', async () => {
    // The first-run settings seed persists through config-editor, whose live
    // reconcile can reach another settings write. Waiting for the record there
    // waits on the very lock this process already owns.
    const dir = await scratch()
    const target = join(dir, 'document')

    await expect(withFileLock(target, async () => {
      const inner = await withFileLock(target, async () => 'inner', { waitMs: 0 })
      return `outer:${inner}`
    }, { waitMs: 0 })).resolves.toBe('outer:inner')
    expect(await readdir(dir)).toEqual([])
  })

  it('warns once when a call nests inside its own lock operation', async () => {
    // Re-entrancy is safety, not a license to nest: a nested profile write can
    // still lose the outer edit's snapshot, so every occurrence is surfaced.
    const dir = await scratch()
    const target = join(dir, 'document')
    const writes: string[] = []
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk))
      return true
    })
    try {
      await withFileLock(target, async () => {
        await withFileLock(target, async () => 'inner', { waitMs: 0 })
      }, { waitMs: 0 })
    } finally { spy.mockRestore() }
    const warnings = writes.filter(line => line.includes('acquired again inside its own lock operation'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(`${target}.lock`)
  })

  it('recovers when a crash left a partial write and a lock naming a dead holder', async () => {
    // The SIGKILL residue of a writer: a data temp beside the target and a
    // complete lock record whose process is gone. The next boot reclaims the
    // lock and commits a clean replacement; neither artifact blocks it.
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(target, 'old')
    await writeFile(`${target}.deadbeef.tmp`, 'partial')
    await writeFile(`${target}.lock`, record(EXITED_PID))

    await expect(withFileLock(target, () => writeFileAtomic(target, 'new', { mode: 0o600 }), { waitMs: 0 }))
      .resolves.toBeUndefined()
    expect(await readFile(target, 'utf8')).toBe('new')
    expect(await readdir(dir)).not.toContain('document.lock')
  })

  it('waits for a holder whose process exists under another user', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    const kill = process.kill.bind(process)
    vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === EXITED_PID) throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' })
      return kill(target, signal)
    })

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
  })

  it('keeps its own lock when the runtime cannot probe itself', async () => {
    // The browser Worker's process shim reports its own PID as absent.
    probeExited([process.pid])
    const dir = await scratch()
    const target = join(dir, 'document')
    let release = (): void => {}
    const holder = withFileLock(target, () => new Promise<void>((resolve) => { release = resolve }))
    await waitForLock(`${target}.lock`)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    release()
    await holder
  })

  it('keeps a lock whose holder reused the exited PID while this contender claimed it', async () => {
    probeExited([EXITED_PID], 1)
    const dir = await scratch()
    const target = join(dir, 'document')
    const held = record(EXITED_PID)
    await writeFile(`${target}.lock`, held)
    state.afterClaim = async () => {
      state.afterClaim = undefined
      await rm(`${target}.lock`)
      await writeFile(`${target}.lock`, held)
    }

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
  })

  it('waits when the exited holder\'s lock cannot be removed', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.lockRemovalFails = true
    const operation = vi.fn(async () => {})

    await expect(withFileLock(target, operation, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(operation).not.toHaveBeenCalled()
  })

  it('waits for a lock it cannot read', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await mkdir(`${target}.lock`)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
  })

  it('leaves an exited holder\'s lock to the contender that claimed its record', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    probeExited()
    const held = record(EXITED_PID)
    await writeFile(`${target}.lock`, held)
    const claim = `${target}.lock.takeover-${createHash('sha256').update(held).digest('hex').slice(0, 16)}`
    await writeFile(claim, '1\n')

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(held)
  })

  it('keeps a lock that another contender acquired while this one claimed the exited record', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    // Another live process (not this one) won the claim race; its PID must
    // read as a held lock, unlike a record naming this process but not held.
    const successor = record(process.ppid)
    state.afterClaim = async () => {
      state.afterClaim = undefined
      await writeFile(`${target}.lock`, successor)
    }

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(successor)
    expect(await readdir(dir)).toEqual(['document.lock'])
  })

  it('retries after a claim is refused with EPERM', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.claimFailure = 'EPERM'
    setTimeout(() => { state.claimFailure = undefined }, 30)

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 10_000 })).resolves.toBe('acquired')
  })

  it('surfaces a claim failure that is not contention', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.claimFailure = 'EIO'
    const operation = vi.fn(async () => {})

    await expect(withFileLock(target, operation)).rejects.toMatchObject({ code: 'EIO' })
    expect(operation).not.toHaveBeenCalled()
  })

  it('runs the operation when its claim cannot be removed afterwards', async () => {
    probeExited()
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, record(EXITED_PID))
    state.claimRemovalFails = true

    await expect(withFileLock(target, async () => 'acquired', { waitMs: 0 })).resolves.toBe('acquired')
  })

  it('waits for the caller-stated limit rather than the protocol default', async () => {
    // An operation whose work includes a network round trip legitimately holds
    // the lock far longer than the render-and-rename the default was sized
    // for. The limit is per call so one such operation cannot fail every other
    // writer of the same file, and a caller that states a short one still
    // fails fast.
    const dir = await scratch()
    const target = join(dir, 'document')
    let release = (): void => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    const holder = withFileLock(target, () => held)
    // The holder owns the lock once its lockfile exists; contending before
    // that would measure nothing.
    await waitForLock(`${target}.lock`)

    // Elapsed time is the assertion that distinguishes a honoured limit from
    // the ignored argument: without it the contender simply waits out the
    // protocol default and fails with the same message.
    const startedAt = Date.now()
    await expect(withFileLock(target, async () => 'impatient', { waitMs: 50 }))
      .rejects.toThrow(/timed out waiting for the writer lock/)
    expect(Date.now() - startedAt).toBeLessThan(1_000)

    const patient = withFileLock(target, async () => 'patient', { waitMs: 10_000 })
    release()
    await holder
    expect(await patient).toBe('patient')
  })
})

describe('publishNewFile', () => {
  it.each([undefined, 'EPERM', 'EISDIR', 'ENOTSUP'] as const)('publishes once and refuses an existing target (link failure: %s)', async (code) => {
    const dir = await scratch()
    const target = join(dir, 'target')
    state.everyLinkFailure = code
    await writeFile(join(dir, 'first'), 'first')
    await writeFile(join(dir, 'second'), 'second')

    await publishNewFile(join(dir, 'first'), target)
    await expect(publishNewFile(join(dir, 'second'), target)).rejects.toMatchObject({ code: 'EEXIST' })

    expect(await readFile(target, 'utf8')).toBe('first')
    expect((await readdir(dir)).filter(name => name.includes('.lock'))).toEqual([])
  })

  it('lets exactly one of many concurrent publishers win without hard links', async () => {
    const dir = await scratch()
    const target = join(dir, 'target')
    state.everyLinkFailure = 'EPERM'
    const names = Array.from({ length: 12 }, (_, index) => `staged-${String(index)}`)
    await Promise.all(names.map(name => writeFile(join(dir, name), name)))

    const results = await Promise.allSettled(names.map(name => publishNewFile(join(dir, name), target)))

    const winners = names.filter((_, index) => results[index]!.status === 'fulfilled')
    expect(winners).toHaveLength(1)
    expect(await readFile(target, 'utf8')).toBe(winners[0])
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'EEXIST' })
    }
  })

  it('propagates a link failure that is not missing hard-link support', async () => {
    const dir = await scratch()
    state.everyLinkFailure = 'EIO'
    await writeFile(join(dir, 'staged'), 'x')
    await expect(publishNewFile(join(dir, 'staged'), join(dir, 'target'))).rejects.toMatchObject({ code: 'EIO' })
    await expect(stat(join(dir, 'target'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('linkOrCopyNewFile', () => {
  it.each([undefined, 'EPERM'] as const)('keeps the source and refuses an existing target (link failure: %s)', async (code) => {
    const dir = await scratch()
    state.everyLinkFailure = code
    await writeFile(join(dir, 'source'), 'body')
    await linkOrCopyNewFile(join(dir, 'source'), join(dir, 'copy'))
    await expect(linkOrCopyNewFile(join(dir, 'source'), join(dir, 'copy'))).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(join(dir, 'source'), 'utf8')).toBe('body')
    expect(await readFile(join(dir, 'copy'), 'utf8')).toBe('body')
    expect((await readdir(dir)).sort()).toEqual(['copy', 'source'])
  })

  it('propagates other link failures', async () => {
    const dir = await scratch()
    state.everyLinkFailure = 'EIO'
    await writeFile(join(dir, 'source'), 'body')
    await expect(linkOrCopyNewFile(join(dir, 'source'), join(dir, 'copy'))).rejects.toMatchObject({ code: 'EIO' })
  })
})

describe('filesystemKeepsPrivateModes', () => {
  it('stays strict when the probe cannot run and leaves no probe file behind', async () => {
    const dir = await scratch()
    const missing = join(dir, 'missing')
    expect(filesystemKeepsPrivateModes(missing)).toBe(process.platform !== 'win32')
    filesystemKeepsPrivateModes(dir)
    expect(await readdir(dir)).toEqual([])
  })
})
