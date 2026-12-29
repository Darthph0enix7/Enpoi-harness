import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { installVault, uninstallVault, closeVaultLayer } from '../src/vault/fslayer.ts'
import { deriveFileKey, readFileData } from '../src/vault/record.ts'
import { origFs } from '../src/vault/originals.ts'

const dirs: string[] = []
afterEach(() => {
  try { uninstallVault() } catch { /* not installed */ }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vault-close-'))
  dirs.push(dir)
  return dir
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

function rawRead(path: string): Buffer {
  const fd = origFs.openSync(path, 'r')
  try {
    const size = Number(origFs.fstatSync(fd, { bigint: true }).size)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const read = origFs.readSync(fd, buffer, offset, size - offset, offset)
      if (read <= 0) break
      offset += read
    }
    return buffer.subarray(0, offset)
  } finally {
    origFs.closeSync(fd)
  }
}

describe('closing the vault', () => {
  it('refuses every later read and write below home, including open handles and derived keys', async () => {
    const root = scratch()
    const home = join(root, 'home')
    fs.mkdirSync(home)
    const key = randomBytes(32)
    installVault({ dataKey: key, homeRoot: home, caseInsensitive: false })
    const path = join(home, 'chat.jsonl')
    fs.writeFileSync(path, 'before')
    const fd = fs.openSync(path, 'a')
    const handle = await fsp.open(path, 'r+')
    const rawBefore = rawRead(path)
    const sizeBefore = rawBefore.length

    closeVaultLayer()
    key.fill(0)

    expect(() => { fs.writeFileSync(path, 'after') }).toThrow()
    expect(() => { fs.appendFileSync(path, 'after') }).toThrow()
    expect(() => fs.readFileSync(path)).toThrow()
    expect(() => fs.openSync(path, 'a')).toThrow()
    expect(() => fs.writeSync(fd, 'after')).toThrow()
    await expect(handle.write('after')).rejects.toThrow()
    await expect(handle.read(Buffer.alloc(4), 0, 4, 0)).rejects.toThrow()
    expect(() => deriveFileKey(key, randomBytes(16))).toThrow()
    expect(() => readFileData(path, key)).toThrow()
    expect(codeOf((() => { try { fs.writeFileSync(path, 'after') } catch (error) { return error } })())).toBe('EIO')

    // No byte was written after the close decision.
    expect(rawRead(path).equals(rawBefore)).toBe(true)
    expect(rawRead(path).length).toBe(sizeBefore)

    // Paths outside the encrypted folder still work (temp folder cleanup).
    const outside = join(root, 'outside.txt')
    fs.writeFileSync(outside, 'ok')
    expect(readFileSync(outside, 'utf8')).toBe('ok')
  })
})

describe('closed vault descriptors', () => {
  it('makes a later close of a closed vault descriptor harmless when the number is reused', () => {
    const root = scratch()
    const home = join(root, 'home')
    fs.mkdirSync(home)
    const key = randomBytes(32)
    installVault({ dataKey: key, homeRoot: home, caseInsensitive: false })
    const vaultPath = join(home, 'chat.jsonl')
    fs.writeFileSync(vaultPath, 'before')
    const oldFd = fs.openSync(vaultPath, 'a')
    closeVaultLayer()
    key.fill(0)

    const outside = join(root, 'outside.txt')
    const newFd = fs.openSync(outside, 'w+')
    // The closed vault descriptor number is reserved, so the new file cannot
    // reuse it while a stale close is still possible.
    expect(newFd).not.toBe(oldFd)
    // A stale close of the old vault descriptor must not close the new file.
    fs.closeSync(oldFd)
    fs.writeSync(newFd, 'still open')
    expect(readFileSync(outside, 'utf8')).toBe('still open')
    fs.closeSync(newFd)
    expect(() => { fs.writeSync(newFd, 'closed') }).toThrow()
  })

  it('makes an asynchronous close of a closed vault descriptor harmless', async () => {
    const root = scratch()
    const home = join(root, 'home')
    fs.mkdirSync(home)
    const key = randomBytes(32)
    installVault({ dataKey: key, homeRoot: home, caseInsensitive: false })
    const vaultPath = join(home, 'chat.jsonl')
    fs.writeFileSync(vaultPath, 'before')
    const oldFd = fs.openSync(vaultPath, 'a')
    closeVaultLayer()
    key.fill(0)

    const outside = join(root, 'outside.txt')
    const newFd = fs.openSync(outside, 'w+')
    expect(newFd).not.toBe(oldFd)
    await new Promise<void>((resolve, reject) => {
      fs.close(oldFd, (error) => { if (error === null || error === undefined) resolve(); else reject(error) })
    })
    fs.writeSync(newFd, 'still open')
    expect(readFileSync(outside, 'utf8')).toBe('still open')
    fs.closeSync(newFd)
  })

  it('lets a new open reuse a closed vault descriptor number and close it normally', () => {
    const root = scratch()
    const home = join(root, 'home')
    fs.mkdirSync(home)
    const key = randomBytes(32)
    installVault({ dataKey: key, homeRoot: home, caseInsensitive: false })
    const vaultPath = join(home, 'chat.jsonl')
    fs.writeFileSync(vaultPath, 'before')
    const oldFd = fs.openSync(vaultPath, 'a')
    // Force the fallback path where the placeholder cannot be opened, so the
    // closed number is remembered instead of reserved.
    const realOpenSync = origFs.openSync
    origFs.openSync = ((path: unknown, ...rest: unknown[]) => {
      if (path === devNull) throw Object.assign(new Error('EMFILE: injected'), { code: 'EMFILE' })
      return (realOpenSync as (...args: unknown[]) => number)(path, ...rest)
    }) as typeof origFs.openSync
    try {
      closeVaultLayer()
    } finally {
      origFs.openSync = realOpenSync
    }
    key.fill(0)

    const outside = join(root, 'outside.txt')
    const newFd = fs.openSync(outside, 'w+')
    expect(newFd).toBe(oldFd)
    fs.writeSync(newFd, 'reused')
    fs.closeSync(newFd)
    expect(() => { fs.writeSync(newFd, 'closed') }).toThrow()
  })
})
