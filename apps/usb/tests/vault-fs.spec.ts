import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { origFs } from '../src/vault/originals.ts'
import { installVault, uninstallVault } from '../src/vault/fslayer.ts'
import { classify } from '../src/vault/fslayer-path.ts'
import { MAGIC, clearCache } from '../src/vault/record.ts'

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

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN'
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function normalizeStats(stats: fs.Stats): unknown {
  return {
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    isSymbolicLink: stats.isSymbolicLink(),
    size: stats.isFile() ? stats.size : undefined,
    mode: stats.mode & 0o777,
  }
}

function normalizeEntries(entries: fs.Dirent[]): unknown {
  return entries
    .map(entry => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

type Op =
  | { kind: 'writeFile'; path: string; data: string; flag: string }
  | { kind: 'appendFile'; path: string; data: string }
  | { kind: 'readFile'; path: string }
  | { kind: 'stat'; path: string }
  | { kind: 'lstat'; path: string }
  | { kind: 'exists'; path: string }
  | { kind: 'access'; path: string }
  | { kind: 'mkdir'; path: string }
  | { kind: 'readdir'; path: string }
  | { kind: 'rename'; src: string; dst: string }
  | { kind: 'copyFile'; src: string; dst: string; flags: number }
  | { kind: 'link'; src: string; dst: string }
  | { kind: 'unlink'; path: string }
  | { kind: 'rm'; path: string }
  | { kind: 'rmdir'; path: string }
  | { kind: 'truncate'; path: string; length: number }
  | { kind: 'chmod'; path: string; mode: number }
  | { kind: 'openWriteRead'; path: string; flags: string; data: string; truncate: number }
  | { kind: 'createReadStream'; path: string; start: number; end: number }
  | { kind: 'opendir'; path: string }
  | { kind: 'realpath'; path: string }

function generateOps(seed: number, count: number): Op[] {
  const random = mulberry32(seed)
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
  const paths = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'dir1', 'dir2', 'dir1/e.txt', 'dir2/f.txt']
  const flags = ['w', 'wx', 'a', 'ax']
  const openFlags = ['w', 'wx', 'a', 'ax', 'r']
  const ops: Op[] = []
  for (let i = 0; i < count; i++) {
    const kind = pick([
      'writeFile', 'appendFile', 'readFile', 'stat', 'lstat', 'exists', 'access', 'mkdir',
      'readdir', 'rename', 'copyFile', 'link', 'unlink', 'rm', 'rmdir', 'truncate', 'chmod',
      'openWriteRead', 'createReadStream', 'opendir', 'realpath',
    ] as const)
    const path = pick(paths)
    const data = randomBytes(Math.floor(random() * 3000)).toString('hex')
    switch (kind) {
      case 'writeFile': ops.push({ kind, path, data, flag: pick(flags) }); break
      case 'appendFile': ops.push({ kind, path, data }); break
      case 'readFile': ops.push({ kind, path }); break
      case 'stat': ops.push({ kind, path }); break
      case 'lstat': ops.push({ kind, path }); break
      case 'exists': ops.push({ kind, path }); break
      case 'access': ops.push({ kind, path }); break
      case 'mkdir': ops.push({ kind, path }); break
      case 'readdir': ops.push({ kind, path }); break
      case 'rename': ops.push({ kind, src: path, dst: pick(paths) }); break
      case 'copyFile': ops.push({ kind, src: path, dst: pick(paths), flags: random() < 0.3 ? fs.constants.COPYFILE_EXCL : 0 }); break
      case 'link': ops.push({ kind, src: path, dst: pick(paths) }); break
      case 'unlink': ops.push({ kind, path }); break
      case 'rm': ops.push({ kind, path }); break
      case 'rmdir': ops.push({ kind, path }); break
      case 'truncate': ops.push({ kind, path, length: Math.floor(random() * 2000) }); break
      case 'chmod': ops.push({ kind, path, mode: pick([0o600, 0o644, 0o700, 0o755]) }); break
      case 'openWriteRead': ops.push({ kind, path, flags: pick(openFlags), data, truncate: Math.floor(random() * 100) }); break
      case 'createReadStream': ops.push({ kind, path, start: Math.floor(random() * 100), end: Math.floor(random() * 2000) }); break
      case 'opendir': ops.push({ kind, path }); break
      case 'realpath': ops.push({ kind, path }); break
    }
  }
  return ops
}

async function runOp(root: string, op: Op): Promise<unknown> {
  const p = (rel: string): string => join(root, rel)
  try {
    switch (op.kind) {
      case 'writeFile':
        fs.writeFileSync(p(op.path), Buffer.from(op.data, 'hex'), { flag: op.flag })
        return { ok: true }
      case 'appendFile':
        fs.appendFileSync(p(op.path), Buffer.from(op.data, 'hex'))
        return { ok: true }
      case 'readFile':
        return { ok: true, value: fs.readFileSync(p(op.path)).toString('hex') }
      case 'stat':
        return { ok: true, value: normalizeStats(fs.statSync(p(op.path))) }
      case 'lstat':
        return { ok: true, value: normalizeStats(fs.lstatSync(p(op.path))) }
      case 'exists':
        return { ok: true, value: fs.existsSync(p(op.path)) }
      case 'access':
        fs.accessSync(p(op.path), fs.constants.F_OK)
        return { ok: true }
      case 'mkdir':
        fs.mkdirSync(p(op.path), { recursive: true })
        return { ok: true }
      case 'readdir':
        return { ok: true, value: normalizeEntries(fs.readdirSync(p(op.path), { withFileTypes: true })) }
      case 'rename': {
        fs.renameSync(p(op.src), p(op.dst))
        return { ok: true, value: fs.existsSync(p(op.dst)) ? fs.readFileSync(p(op.dst)).toString('hex') : null }
      }
      case 'copyFile': {
        fs.copyFileSync(p(op.src), p(op.dst), op.flags)
        return { ok: true, value: fs.readFileSync(p(op.dst)).toString('hex') }
      }
      case 'link': {
        fs.linkSync(p(op.src), p(op.dst))
        return { ok: true, value: fs.readFileSync(p(op.dst)).toString('hex') }
      }
      case 'unlink':
        fs.unlinkSync(p(op.path))
        return { ok: true }
      case 'rm':
        fs.rmSync(p(op.path), { recursive: true, force: true })
        return { ok: true }
      case 'rmdir':
        fs.rmdirSync(p(op.path))
        return { ok: true }
      case 'truncate': {
        fs.truncateSync(p(op.path), op.length)
        return { ok: true, value: fs.readFileSync(p(op.path)).toString('hex') }
      }
      case 'chmod': {
        fs.chmodSync(p(op.path), op.mode)
        return { ok: true, value: fs.statSync(p(op.path)).mode & 0o777 }
      }
      case 'openWriteRead': {
        let fd: number | undefined
        try {
          fd = fs.openSync(p(op.path), op.flags)
          const before = normalizeStats(fs.fstatSync(fd))
          let written = 0
          if (op.flags !== 'r') written = fs.writeSync(fd, Buffer.from(op.data, 'hex'))
          const after = normalizeStats(fs.fstatSync(fd))
          const buffer = Buffer.alloc(4096)
          const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
          const content = buffer.subarray(0, read).toString('hex')
          let truncated: number | undefined
          if (op.flags !== 'r') {
            fs.ftruncateSync(fd, op.truncate)
            truncated = fs.fstatSync(fd).size
          }
          return { ok: true, value: { before, written, after, content, truncated } }
        } finally {
          if (fd !== undefined) {
            try { fs.closeSync(fd) } catch { /* ignore */ }
          }
        }
      }
      case 'createReadStream': {
        const chunks: Buffer[] = []
        await new Promise<void>((resolve, reject) => {
          const stream = fs.createReadStream(p(op.path), { start: op.start, end: op.end })
          stream.on('data', (chunk: string | Buffer) => chunks.push(Buffer.from(chunk as Buffer)))
          stream.on('error', reject)
          stream.on('end', resolve)
        })
        return { ok: true, value: Buffer.concat(chunks).toString('hex') }
      }
      case 'opendir': {
        const dir = fs.opendirSync(p(op.path))
        try {
          const names: string[] = []
          for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) names.push(entry.name)
          return { ok: true, value: names.sort() }
        } finally {
          dir.closeSync()
        }
      }
      case 'realpath':
        return { ok: true, value: relative(root, fs.realpathSync(p(op.path))) }
    }
  } catch (error) {
    return { ok: false, code: errorCode(error) }
  }
}

describe('vault fs layer', () => {
  let root: string
  let home: string
  let plainRoot: string
  let encRoot: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vault-fs-'))
    home = join(root, 'home')
    mkdirSync(home)
    installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: false })
    plainRoot = join(root, 'plain')
    encRoot = join(home, 'work')
    fs.mkdirSync(plainRoot)
    fs.mkdirSync(encRoot)
  })

  afterEach(() => {
    uninstallVault()
    rmSync(root, { recursive: true, force: true })
  })

  it('matches a plain folder across a randomised operation sequence', async () => {
    const ops = generateOps(0x5eed1234, 350)
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!
      const plain = await runOp(plainRoot, op)
      const encrypted = await runOp(encRoot, op)
      expect(encrypted, `operation ${i} ${JSON.stringify(op)}`).toEqual(plain)
    }
  })

  it('keeps FileHandle.fd as the real descriptor and reports plaintext sizes', async () => {
    const path = join(encRoot, 'handle.txt')
    const handle = await fsp.open(path, 'w+')
    try {
      await handle.writeFile('hello handle')
      await handle.sync()
      const stats = await handle.stat()
      expect(stats.size).toBe(12)
      const real = origFs.fstatSync(handle.fd, { bigint: true })
      const physical = origFs.statSync(path, { bigint: true })
      expect(real.ino).toBe(physical.ino)
      expect(real.dev).toBe(physical.dev)
      expect(fs.fstatSync(handle.fd).size).toBe(12)
      const buffer = Buffer.alloc(5)
      const read = await handle.read(buffer, 0, 5, 0)
      expect(read.bytesRead).toBe(5)
      expect(buffer.toString()).toBe('hello')
      await handle.truncate(5)
      expect((await handle.stat()).size).toBe(5)
    } finally {
      await handle.close()
    }
    expect(rawRead(path).subarray(0, 8).equals(MAGIC)).toBe(true)
  })

  it('maps session project folder names and keeps them unreadable on disk', () => {
    const logical = join(home, 'sessions', '--home-anna-Documents--', 'sess1')
    fs.mkdirSync(logical, { recursive: true })
    fs.writeFileSync(join(logical, 'log.jsonl'), '{"type":"session","secret":"MARKER"}')
    const rawSessions = origFs.readdirSync(join(home, 'sessions'))
    expect(rawSessions.length).toBe(1)
    expect(rawSessions[0]).not.toContain('anna')
    expect(rawSessions[0]).toMatch(/^[0-9a-f]{64}$/)
    const rawProject = join(home, 'sessions', rawSessions[0]!)
    expect(origFs.readdirSync(rawProject).sort()).toEqual(['.name', 'sess1'])
    expect(rawRead(join(rawProject, '.name')).includes(Buffer.from('anna'))).toBe(false)
    expect(rawRead(join(rawProject, 'sess1', 'log.jsonl')).includes(Buffer.from('MARKER'))).toBe(false)
    expect(fs.readdirSync(join(home, 'sessions'))).toEqual(['--home-anna-Documents--'])
    expect(fs.readdirSync(join(home, 'sessions'), { withFileTypes: true })[0]!.name).toBe('--home-anna-Documents--')
    expect(fs.readFileSync(join(logical, 'log.jsonl'), 'utf8')).toContain('MARKER')
    expect(fs.statSync(join(logical, 'log.jsonl')).size).toBe(36)
    expect(fs.realpathSync(logical)).toBe(logical)
    const dir = fs.opendirSync(join(home, 'sessions'))
    try {
      expect(dir.readSync()?.name).toBe('--home-anna-Documents--')
    } finally {
      dir.closeSync()
    }
    const renamed = join(home, 'sessions', '--home-anna-Desktop--')
    fs.renameSync(join(home, 'sessions', '--home-anna-Documents--'), renamed)
    expect(fs.readdirSync(join(home, 'sessions'))).toEqual(['--home-anna-Desktop--'])
    expect(fs.readFileSync(join(renamed, 'sess1', 'log.jsonl'), 'utf8')).toContain('MARKER')
    fs.rmSync(renamed, { recursive: true, force: true })
    expect(fs.readdirSync(join(home, 'sessions'))).toEqual([])
  })

  it('keeps only the profile manifest plain and encrypts the user patch', () => {
    const profile = join(home, 'profiles', 'usb')
    fs.mkdirSync(profile, { recursive: true })
    const manifest = '{"name":"dsh-profile-usb","private":true}\n'
    fs.writeFileSync(join(profile, 'package.json'), manifest)
    fs.writeFileSync(join(profile, 'cordis.patch.yml'), 'user: setting\n')
    expect(rawRead(join(profile, 'package.json')).toString()).toBe(manifest)
    expect(rawRead(join(profile, 'cordis.patch.yml')).subarray(0, 8).equals(MAGIC)).toBe(true)
    expect(fs.readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')).toBe('user: setting\n')
  })

  it('resolves symlinked prefixes and refuses symlink escapes', () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const linkToHome = join(root, 'link-to-home')
    symlinkSync(home, linkToHome)
    fs.writeFileSync(join(linkToHome, 'via-link.txt'), 'through a symlink')
    expect(rawRead(join(home, 'via-link.txt')).subarray(0, 8).equals(MAGIC)).toBe(true)
    expect(fs.readFileSync(join(home, 'via-link.txt'), 'utf8')).toBe('through a symlink')

    const escape = join(home, 'escape')
    origFs.symlinkSync(outside, escape)
    writeFileSync(join(outside, 'secret.txt'), 'outside plaintext')
    expect(() => fs.readFileSync(join(escape, 'secret.txt'))).toThrow(/refusing to follow a symlink/)
    expect(fs.lstatSync(escape).isSymbolicLink()).toBe(true)
    fs.unlinkSync(escape)
    expect(fs.existsSync(escape)).toBe(false)
  })

  it('resolves relative paths, file URLs, Buffers, and .. spellings', () => {
    const rel = relative(process.cwd(), join(encRoot, 'rel.txt'))
    fs.writeFileSync(rel, 'relative')
    expect(rawRead(join(encRoot, 'rel.txt')).subarray(0, 8).equals(MAGIC)).toBe(true)
    fs.writeFileSync(pathToFileURL(join(encRoot, 'url.txt')), 'url')
    expect(rawRead(join(encRoot, 'url.txt')).subarray(0, 8).equals(MAGIC)).toBe(true)
    fs.writeFileSync(Buffer.from(join(encRoot, 'buf.txt')), 'buffer')
    expect(rawRead(join(encRoot, 'buf.txt')).subarray(0, 8).equals(MAGIC)).toBe(true)
    fs.writeFileSync(join(encRoot, 'sub', '..', 'dotdot.txt'), 'dotdot')
    expect(rawRead(join(encRoot, 'dotdot.txt')).subarray(0, 8).equals(MAGIC)).toBe(true)
    fs.writeFileSync(join(home, '..', 'outside-dotdot.txt'), 'outside')
    expect(readFileSync(join(root, 'outside-dotdot.txt'), 'utf8')).toBe('outside')
  })

  it('encrypts and decrypts across the folder boundary', () => {
    const inside = join(encRoot, 'inside.txt')
    const outside = join(root, 'outside.txt')
    fs.writeFileSync(inside, 'inside content')
    fs.copyFileSync(inside, outside)
    expect(readFileSync(outside, 'utf8')).toBe('inside content')
    fs.writeFileSync(outside, 'outside content')
    fs.copyFileSync(outside, inside)
    expect(rawRead(inside).subarray(0, 8).equals(MAGIC)).toBe(true)
    expect(fs.readFileSync(inside, 'utf8')).toBe('outside content')

    const movedOut = join(root, 'moved-out.txt')
    fs.renameSync(inside, movedOut)
    expect(readFileSync(movedOut, 'utf8')).toBe('outside content')
    expect(fs.existsSync(inside)).toBe(false)
    fs.renameSync(movedOut, inside)
    expect(rawRead(inside).subarray(0, 8).equals(MAGIC)).toBe(true)
    expect(fs.readFileSync(inside, 'utf8')).toBe('outside content')

    const linkedOut = join(root, 'linked-out.txt')
    fs.linkSync(inside, linkedOut)
    expect(readFileSync(linkedOut, 'utf8')).toBe('outside content')
    const linkedIn = join(encRoot, 'linked-in.txt')
    fs.linkSync(outside, linkedIn)
    expect(rawRead(linkedIn).subarray(0, 8).equals(MAGIC)).toBe(true)
    expect(fs.readFileSync(linkedIn, 'utf8')).toBe('outside content')
  })

  it('refuses unsupported write modes and functions below the folder', () => {
    const path = join(encRoot, 'unsupported.txt')
    fs.writeFileSync(path, 'data')
    expect(() => { fs.writeFileSync(path, 'x', { flag: 'r+' }) }).toThrow(/ENOTSUP/)
    expect(() => fs.createWriteStream(path)).toThrow(/ENOTSUP/)
    expect(() => { fs.cpSync(path, join(encRoot, 'copy.txt')) }).toThrow(/ENOTSUP/)
    expect(() => { fs.symlinkSync(path, join(encRoot, 'link.txt')) }).toThrow(/ENOTSUP/)
    expect(() => fs.globSync(join(encRoot, '*'))).toThrow(/ENOTSUP/)
    expect(() => fs.openAsBlob(path)).toThrow(/ENOTSUP/)
    const fd = fs.openSync(path, 'r+')
    try {
      expect(() => fs.writeSync(fd, 'overwrite', 0)).toThrow(/ENOTSUP/)
    } finally {
      fs.closeSync(fd)
    }
  })

  it('treats case-folded spellings as inside when the filesystem folds case', () => {
    uninstallVault()
    installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: true })
    const classification = classify(join(root, 'HOME', 'x.txt'), true)
    expect(classification.kind).toBe('encrypted')
  })
})

describe('vault fs surface', () => {
  let root: string
  let home: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vault-surface-'))
    home = join(root, 'home')
    mkdirSync(home)
    installVault({ dataKey: randomBytes(32), homeRoot: home, caseInsensitive: false })
  })

  afterEach(() => {
    uninstallVault()
    rmSync(root, { recursive: true, force: true })
  })

  const fsPathNames = [
    'access', 'accessSync', 'appendFile', 'appendFileSync', 'chmod', 'chmodSync', 'chown', 'chownSync',
    'copyFile', 'copyFileSync', 'cp', 'cpSync', 'createReadStream', 'createWriteStream', 'exists', 'existsSync',
    'glob', 'globSync', 'lchown', 'lchownSync', 'link', 'linkSync', 'lstat', 'lstatSync', 'lutimes', 'lutimesSync',
    'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'open', 'openSync', 'openAsBlob', 'opendir', 'opendirSync',
    'readFile', 'readFileSync', 'readdir', 'readdirSync', 'readlink', 'readlinkSync', 'realpath', 'realpathSync',
    'rename', 'renameSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync', 'stat', 'statSync', 'statfs', 'statfsSync',
    'symlink', 'symlinkSync', 'truncate', 'truncateSync', 'unlink', 'unlinkSync', 'unwatchFile', 'utimes', 'utimesSync',
    'watch', 'watchFile', 'writeFile', 'writeFileSync',
  ] as const

  const fspPathNames = [
    'access', 'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'glob', 'lchown', 'link', 'lstat', 'lutimes',
    'mkdir', 'mkdtemp', 'open', 'openAsBlob', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rename',
    'rm', 'rmdir', 'stat', 'statfs', 'symlink', 'truncate', 'unlink', 'utimes', 'watch', 'writeFile',
  ] as const

  const refused = new Set([
    'fs.createWriteStream', 'fs.cp', 'fs.cpSync', 'fs.symlink', 'fs.symlinkSync', 'fs.openAsBlob',
    'fs.glob', 'fs.globSync', 'fsp.cp', 'fsp.symlink', 'fsp.openAsBlob', 'fsp.glob',
  ])

  function cbCall(fn: (cb: (error: unknown, value?: unknown) => void) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      try {
        fn((error, value) => {
          if (error) reject(error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'callback error'))
          else resolve(value)
        })
      } catch (error) {
        reject(error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'callback error'))
      }
    })
  }

  async function callFs(name: string, path: string, other: string): Promise<void> {
    switch (name) {
      case 'access': await cbCall((cb) => { fs.access(path, cb) }); break
      case 'accessSync': fs.accessSync(path); break
      case 'appendFile': await cbCall((cb) => { fs.appendFile(path, 'x', cb) }); break
      case 'appendFileSync': fs.appendFileSync(path, 'x'); break
      case 'chmod': await cbCall((cb) => { fs.chmod(path, 0o600, cb) }); break
      case 'chmodSync': fs.chmodSync(path, 0o600); break
      case 'chown': await cbCall((cb) => { fs.chown(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0, cb) }); break
      case 'chownSync': fs.chownSync(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0); break
      case 'copyFile': await cbCall((cb) => { fs.copyFile(path, other, cb) }); break
      case 'copyFileSync': fs.copyFileSync(path, other); break
      case 'cp': await cbCall((cb) => { fs.cp(path, other, cb) }); break
      case 'cpSync': fs.cpSync(path, other); break
      case 'createReadStream': { const stream = fs.createReadStream(path); stream.on('error', () => {}); stream.destroy(); break }
      case 'createWriteStream': { const stream = fs.createWriteStream(path); stream.on('error', () => {}); stream.destroy(); break }
      // oxlint-disable-next-line typescript/no-deprecated -- the surface test must cover every exported path function
      case 'exists': await new Promise<void>((resolve) => { fs.exists(path, () => { resolve() }) }); break
      case 'existsSync': fs.existsSync(path); break
      case 'glob': await cbCall((cb) => { fs.glob(path, cb) }); break
      case 'globSync': fs.globSync(path); break
      case 'lchown': await cbCall((cb) => { fs.lchown(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0, cb) }); break
      case 'lchownSync': fs.lchownSync(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0); break
      case 'link': await cbCall((cb) => { fs.link(path, other, cb) }); break
      case 'linkSync': fs.linkSync(path, other); break
      case 'lstat': await cbCall((cb) => { fs.lstat(path, cb) }); break
      case 'lstatSync': fs.lstatSync(path); break
      case 'lutimes': await cbCall((cb) => { fs.lutimes(path, new Date(), new Date(), cb) }); break
      case 'lutimesSync': fs.lutimesSync(path, new Date(), new Date()); break
      case 'mkdir': await cbCall((cb) => { fs.mkdir(other, cb) }); break
      case 'mkdirSync': fs.mkdirSync(other); break
      case 'mkdtemp': await cbCall((cb) => { fs.mkdtemp(other, cb) }); break
      case 'mkdtempSync': fs.mkdtempSync(other); break
      case 'open': await cbCall((cb) => { fs.open(path, 'r', (error, fd) => { if (typeof fd === 'number') fs.closeSync(fd); cb(error) }) }); break
      case 'openSync': { const fd = fs.openSync(path, 'r'); fs.closeSync(fd); break }
      case 'openAsBlob': await fs.openAsBlob(path); break
      case 'opendir': await cbCall((cb) => { fs.opendir(path, (error, dir) => { if (dir !== undefined) dir.closeSync(); cb(error) }) }); break
      case 'opendirSync': { const dir = fs.opendirSync(path); dir.closeSync(); break }
      case 'readFile': await cbCall((cb) => { fs.readFile(path, cb) }); break
      case 'readFileSync': fs.readFileSync(path); break
      case 'readdir': await cbCall((cb) => { fs.readdir(path, cb) }); break
      case 'readdirSync': fs.readdirSync(path); break
      case 'readlink': await cbCall((cb) => { fs.readlink(path, cb) }); break
      case 'readlinkSync': fs.readlinkSync(path); break
      case 'realpath': await cbCall((cb) => { fs.realpath(path, cb) }); break
      case 'realpathSync': fs.realpathSync(path); break
      case 'rename': await cbCall((cb) => { fs.rename(path, other, cb) }); break
      case 'renameSync': fs.renameSync(path, other); break
      case 'rm': await cbCall((cb) => { fs.rm(path, { force: true }, cb) }); break
      case 'rmSync': fs.rmSync(path, { force: true }); break
      case 'rmdir': await cbCall((cb) => { fs.rmdir(other, cb) }); break
      case 'rmdirSync': fs.rmdirSync(other); break
      case 'stat': await cbCall((cb) => { fs.stat(path, cb) }); break
      case 'statSync': fs.statSync(path); break
      case 'statfs': await cbCall((cb) => { fs.statfs(path, cb) }); break
      case 'statfsSync': fs.statfsSync(path); break
      case 'symlink': await cbCall((cb) => { fs.symlink(path, other, cb) }); break
      case 'symlinkSync': fs.symlinkSync(path, other); break
      case 'truncate': await cbCall((cb) => { fs.truncate(path, 1, cb) }); break
      case 'truncateSync': fs.truncateSync(path, 1); break
      case 'unlink': await cbCall((cb) => { fs.unlink(path, cb) }); break
      case 'unlinkSync': fs.unlinkSync(path); break
      case 'unwatchFile': fs.unwatchFile(path); break
      case 'utimes': await cbCall((cb) => { fs.utimes(path, new Date(), new Date(), cb) }); break
      case 'utimesSync': fs.utimesSync(path, new Date(), new Date()); break
      case 'watch': { const watcher = fs.watch(path); watcher.close(); break }
      case 'watchFile': fs.watchFile(path, { persistent: false }, () => {}); fs.unwatchFile(path); break
      case 'writeFile': await cbCall((cb) => { fs.writeFile(path, 'x', cb) }); break
      case 'writeFileSync': fs.writeFileSync(path, 'x'); break
      default: throw new Error(`unhandled fs function ${name}`)
    }
  }

  async function callFsp(name: string, path: string, other: string): Promise<void> {
    switch (name) {
      case 'access': await fsp.access(path); break
      case 'appendFile': await fsp.appendFile(path, 'x'); break
      case 'chmod': await fsp.chmod(path, 0o600); break
      case 'chown': await fsp.chown(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0); break
      case 'copyFile': await fsp.copyFile(path, other); break
      case 'cp': await fsp.cp(path, other); break
      case 'glob': await (fsp.glob(path) as unknown as Promise<unknown>); break
      case 'lchown': await fsp.lchown(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0); break
      case 'link': await fsp.link(path, other); break
      case 'lstat': await fsp.lstat(path); break
      case 'lutimes': await fsp.lutimes(path, new Date(), new Date()); break
      case 'mkdir': await fsp.mkdir(other); break
      case 'mkdtemp': await fsp.mkdtemp(other); break
      case 'open': { const handle = await fsp.open(path, 'r'); await handle.close(); break }
      case 'openAsBlob': await (fsp as unknown as { openAsBlob: (p: string) => Promise<Blob> }).openAsBlob(path); break
      case 'opendir': { const dir = await fsp.opendir(path); await dir.close(); break }
      case 'readFile': await fsp.readFile(path); break
      case 'readdir': await fsp.readdir(path); break
      case 'readlink': await fsp.readlink(path); break
      case 'realpath': await fsp.realpath(path); break
      case 'rename': await fsp.rename(path, other); break
      case 'rm': await fsp.rm(path, { force: true }); break
      case 'rmdir': await fsp.rmdir(other); break
      case 'stat': await fsp.stat(path); break
      case 'statfs': await fsp.statfs(path); break
      case 'symlink': await fsp.symlink(path, other); break
      case 'truncate': await fsp.truncate(path, 1); break
      case 'unlink': await fsp.unlink(path); break
      case 'utimes': await fsp.utimes(path, new Date(), new Date()); break
      case 'watch': { const watcher = fsp.watch(path); await watcher.return?.(); break }
      case 'writeFile': await fsp.writeFile(path, 'x'); break
      default: throw new Error(`unhandled fsp function ${name}`)
    }
  }

  it('lists every exported path-taking fs function and proves it is supported or refuses', async () => {
    const file = join(home, 'file.txt')
    fs.writeFileSync(file, 'content')
    const dir = join(home, 'dir')
    fs.mkdirSync(dir)
    const other = join(home, 'other')
    const prefix = join(home, 'tmp-')
    const results: string[] = []
    for (const name of fsPathNames) {
      if (typeof (fs as unknown as Record<string, unknown>)[name] !== 'function') continue
      let refusedHere = false
      try {
        const target = name.startsWith('mkdtemp') ? prefix : other
        await callFs(name, file, target)
      } catch (error) {
        if (errorCode(error) === 'ENOTSUP') refusedHere = true
      }
      const key = `fs.${name}`
      if (refusedHere) results.push(key)
      expect(refusedHere, `${key} refusal mismatch`).toBe(refused.has(key))
    }
    for (const name of fspPathNames) {
      if (typeof (fsp as unknown as Record<string, unknown>)[name] !== 'function') continue
      let refusedHere = false
      try {
        await callFsp(name, file, name === 'mkdir' || name === 'mkdtemp' || name === 'rmdir' ? (name === 'mkdtemp' ? prefix : other) : other)
      } catch (error) {
        if (errorCode(error) === 'ENOTSUP') refusedHere = true
      }
      const key = `fsp.${name}`
      if (refusedHere) results.push(key)
      expect(refusedHere, `${key} refusal mismatch`).toBe(refused.has(key))
    }
    expect(results.sort()).toEqual([...refused].sort())
  })
})

describe('vault handle and stream review fixes', () => {
  let root: string
  let home: string
  let key: Buffer

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vault-handle-'))
    home = join(root, 'home')
    mkdirSync(home)
    key = randomBytes(32)
    installVault({ dataKey: key, homeRoot: home, caseInsensitive: false })
  })

  afterEach(() => {
    uninstallVault()
    rmSync(root, { recursive: true, force: true })
  })

  it('two append handles stay consistent after the index cache was emptied', async () => {
    const f = join(home, 'log')
    const a = await fsp.open(f, 'a')
    await a.appendFile('one\n')
    clearCache()
    const b = await fsp.open(f, 'a')
    await b.appendFile('two\n')
    await a.appendFile('three\n')
    await a.close()
    await b.close()
    expect(fs.readFileSync(f, 'utf8')).toBe('one\ntwo\nthree\n')
  })

  it('a reader sees growth after the index cache was emptied', async () => {
    const f = join(home, 'log')
    fs.writeFileSync(f, 'one\n')
    const r = await fsp.open(f, 'r')
    await r.read(Buffer.alloc(4), 0, 4, 0)
    clearCache()
    fs.appendFileSync(f, 'two\n')
    const b = Buffer.alloc(8)
    const { bytesRead } = await r.read(b, 0, 8, 0)
    await r.close()
    expect(b.subarray(0, bytesRead).toString()).toBe('one\ntwo\n')
  })

  it('a stream from an open handle ends', async () => {
    const f = join(home, 'x')
    fs.writeFileSync(f, 'hello')
    const h = await fsp.open(f, 'r')
    let out = ''
    await Promise.race([
      (async () => {
        for await (const c of h.createReadStream()) out += String(c)
      })(),
      new Promise((_, no) => { setTimeout(() => { no(new Error('hangs')) }, 1500) }),
    ])
    await h.close().catch(() => {})
    expect(out).toBe('hello')
  })

  it('a stream honours start, end, autoClose and emits open and ready', async () => {
    const f = join(home, 'stream')
    fs.writeFileSync(f, '0123456789')
    const events: string[] = []
    const chunks: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      const stream = fs.createReadStream(f, { start: 2, end: 5, autoClose: true })
      stream.on('open', () => events.push('open'))
      stream.on('ready', () => events.push('ready'))
      stream.on('data', (chunk: string | Buffer) => chunks.push(Buffer.from(chunk as Buffer)))
      stream.on('error', reject)
      stream.on('end', resolve)
    })
    expect(Buffer.concat(chunks).toString()).toBe('2345')
    expect(events).toEqual(['open', 'ready'])
  })

  it('a stream sees growth after the index cache was emptied', async () => {
    const f = join(home, 'grow')
    const original = `one${'x'.repeat(100)}`
    fs.writeFileSync(f, original)
    const stream = fs.createReadStream(f, { highWaterMark: 2 })
    const chunks: Buffer[] = []
    let appended = false
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (chunk: string | Buffer) => {
        chunks.push(Buffer.from(chunk as Buffer))
        if (!appended) {
          appended = true
          clearCache()
          fs.appendFileSync(f, 'two')
        }
      })
      stream.on('error', reject)
      stream.on('end', resolve)
    })
    expect(Buffer.concat(chunks).toString()).toBe(`${original}two`)
  })

  it('truncating inside a record on an ax handle reopens the replaced file', async () => {
    const f = join(home, 'ax-trunc')
    const h = await fsp.open(f, 'ax')
    await h.writeFile('abcdefghij')
    await h.truncate(5)
    expect((await h.stat()).size).toBe(5)
    await h.appendFile('XY')
    expect(fs.readFileSync(f, 'utf8')).toBe('abcdeXY')
    await h.close()
  })

  it('refuses to truncate a handle whose path was replaced', async () => {
    const f = join(home, 'replaced')
    fs.writeFileSync(f, 'original-content')
    const h = await fsp.open(f, 'r+')
    const other = join(home, 'other')
    fs.renameSync(f, other)
    fs.writeFileSync(f, 'new-file-content')
    await expect(h.truncate(3)).rejects.toThrow(/file changed while truncating/)
    expect(fs.readFileSync(f, 'utf8')).toBe('new-file-content')
    expect(fs.readFileSync(other, 'utf8')).toBe('original-content')
    await h.close()
  })

  it('keeps a handle usable after its path was renamed', async () => {
    const f = join(home, 'before')
    const h = await fsp.open(f, 'a+')
    await h.writeFile('one')
    const moved = join(home, 'after')
    fs.renameSync(f, moved)
    await h.appendFile('two')
    await h.close()
    expect(fs.readFileSync(moved, 'utf8')).toBe('onetwo')
  })

  it('rejects ftruncate on a read-only handle', () => {
    const f = join(home, 'readonly')
    fs.writeFileSync(f, 'data')
    const fd = fs.openSync(f, 'r')
    try {
      expect(() => { fs.ftruncateSync(fd, 2) }).toThrow(/EBADF/)
    } finally {
      fs.closeSync(fd)
    }
  })

  it('recovers from a short write without poisoning the cached index', () => {
    const f = join(home, 'short')
    fs.writeFileSync(f, 'abc')
    clearCache()
    const original = origFs.writeSync
    let calls = 0
    origFs.writeSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number, length?: number, position?: number | null) => {
      calls++
      if (calls === 1) return original(fd, buffer, offset ?? 0, 1, position ?? null)
      return original(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position ?? null)
    }) as typeof origFs.writeSync
    try {
      expect(() => { fs.appendFileSync(f, 'def') }).toThrow(/short write/)
    } finally {
      origFs.writeSync = original
    }
    expect(fs.readFileSync(f, 'utf8')).toBe('abc')
    fs.appendFileSync(f, 'def')
    expect(fs.readFileSync(f, 'utf8')).toBe('abcdef')
  })

  it('lists a project with a damaged name file under its raw hex name and opens it', () => {
    fs.mkdirSync(join(home, 'sessions', '--p--', 's1'), { recursive: true })
    fs.writeFileSync(join(home, 'sessions', '--p--', 's1', 'log'), 'x')
    uninstallVault()
    const dir = join(home, 'sessions', origFs.readdirSync(join(home, 'sessions'))[0]!)
    origFs.truncateSync(join(dir, '.name'), 0)
    installVault({ dataKey: key, homeRoot: home, caseInsensitive: false })
    const names = fs.readdirSync(join(home, 'sessions'))
    expect(names).toHaveLength(1)
    expect(names[0]).not.toBe('')
    expect(names[0]).toMatch(/^[0-9a-f]{64}$/)
    expect(fs.existsSync(join(home, 'sessions', names[0]!, 's1'))).toBe(true)
    expect(fs.readFileSync(join(home, 'sessions', names[0]!, 's1', 'log'), 'utf8')).toBe('x')
    expect(fs.readdirSync(join(home, 'sessions', names[0]!))).toEqual(['s1'])
  })

  it('hides .name from project folder listings', () => {
    const logical = join(home, 'sessions', '--p--')
    fs.mkdirSync(join(logical, 's1'), { recursive: true })
    fs.writeFileSync(join(logical, 's1', 'log'), 'x')
    expect(fs.readdirSync(logical)).toEqual(['s1'])
    expect(fs.readdirSync(logical, { recursive: true }).sort()).toEqual(['s1', join('s1', 'log')])
    const dir = fs.opendirSync(logical)
    try {
      expect(dir.readSync()?.name).toBe('s1')
      expect(dir.readSync()).toBeNull()
    } finally {
      dir.closeSync()
    }
  })
})
