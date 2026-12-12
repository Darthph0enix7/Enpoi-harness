/** Download lock: exclusivity, stale reclaim and ownership on release. */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acquireLock, isProcessAlive, LockBusyError } from '../src/lock.ts'

const dirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-lock-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('download lock', () => {
  it('acquires, exposes the owner and releases', async () => {
    const dir = await tempDir()
    const path = join(dir, '.lock')
    const lock = await acquireLock(path)
    expect(await readFile(path, 'utf8')).toContain(String(process.pid))
    await lock.release()
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails fast when a live process owns the lock', async () => {
    const dir = await tempDir()
    const path = join(dir, '.lock')
    await writeFile(path, `${process.ppid}\n2026-01-01T00:00:00.000Z\n`)
    await expect(acquireLock(path)).rejects.toBeInstanceOf(LockBusyError)
  })

  it('reclaims a lock whose owner process is gone', async () => {
    const dir = await tempDir()
    const path = join(dir, '.lock')
    // A PID that cannot be alive on a normal host.
    await writeFile(path, '2147483646\n2026-01-01T00:00:00.000Z\n')
    let staleOwner: number | undefined
    const lock = await acquireLock(path, { onStale: (_path, owner) => { staleOwner = owner } })
    expect(staleOwner).toBe(2147483646)
    expect(await readFile(path, 'utf8')).toContain(String(process.pid))
    await lock.release()
  })

  it('does not let a non-owner release someone else lock', async () => {
    const dir = await tempDir()
    const path = join(dir, '.lock')
    const lock = await acquireLock(path)
    // Simulate the lock being reclaimed by another process.
    await writeFile(path, `${process.ppid}\n2026-01-01T00:00:00.000Z\n`)
    await lock.release()
    expect(await readFile(path, 'utf8')).toContain(String(process.ppid))
    await rm(path, { force: true })
  })

  it('detects the current process as alive', () => {
    expect(isProcessAlive(process.pid)).toBe(true)
    expect(isProcessAlive(0)).toBe(false)
    expect(isProcessAlive(-1)).toBe(false)
  })
})
