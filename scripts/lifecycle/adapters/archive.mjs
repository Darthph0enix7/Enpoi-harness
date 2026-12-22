/**
 * Archive adapter: pure-Node zip extract/create (no external tools), tar.gz
 * extraction via the platform `tar`, and SHA-256 verification.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { mkdirp, renameWithRetry } from './fs.mjs'

export function sha256File(file, options = {}) {
  const cryptoImpl = options.crypto ?? crypto
  if (options.fs) {
    const data = options.fs.readFileSync(file)
    return cryptoImpl.createHash('sha256').update(data).digest('hex')
  }
  const hash = cryptoImpl.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  try {
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (read === 0) break
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

export function sha256Bytes(data, options = {}) {
  const cryptoImpl = options.crypto ?? crypto
  return cryptoImpl.createHash('sha256').update(data).digest('hex')
}

/** Verify a file against an expected hex digest (case-insensitive). */
export function verifySha256(file, expected, options = {}) {
  let actual
  try {
    actual = sha256File(file, options)
  } catch (error) {
    return { ok: false, expected, actual: undefined, error: error instanceof Error ? error.message : String(error) }
  }
  const ok = typeof expected === 'string' && actual.toLowerCase() === expected.trim().toLowerCase()
  return { ok, expected, actual }
}

// ── CRC-32 (for zip) ────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** Sanitize one archive entry name; rejects absolute paths and traversal. */
export function safeEntryName(name) {
  const normalized = String(name).replaceAll('\\', '/')
  if (normalized === '' || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`archive entry has an absolute path: ${name}`)
  }
  const parts = normalized.split('/').filter(part => part !== '' && part !== '.')
  if (parts.some(part => part === '..')) throw new Error(`archive entry escapes the destination: ${name}`)
  return parts.join('/')
}

/**
 * Extract a zip archive with pure Node built-ins (stored + deflated entries).
 * Long paths are handled by the caller's fs path; no external Expand-Archive
 * dependency and no symlink entries (Windows bundles are symlink-free).
 */
export function extractZip(zipFile, destination, options = {}) {
  const fsImpl = options.fs ?? fs
  const buffer = fsImpl.readFileSync(zipFile)
  // Locate End Of Central Directory (signature 0x06054b50), scanning from the end.
  let eocd = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error(`extractZip: ${zipFile} is not a zip archive`)
  const entryCount = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  if (entryCount === 0xffff || cdOffset === 0xffffffff) {
    throw new Error(`extractZip: ${zipFile} is a ZIP64 archive (>65535 entries or >4GiB); use extractZipWithTar`)
  }
  let offset = cdOffset
  const extracted = []
  mkdirp(destination, { fs: fsImpl })
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('extractZip: corrupt central directory')
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const rawName = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength
    const name = safeEntryName(rawName)
    if (name === '') continue
    const target = path.join(destination, ...name.split('/'))
    if (rawName.endsWith('/')) {
      mkdirp(target, { fs: fsImpl })
      continue
    }
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('extractZip: corrupt local header')
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = zlib.inflateRawSync(compressed)
    else throw new Error(`extractZip: unsupported compression method ${method} for ${name}`)
    if (data.length !== uncompressedSize) throw new Error(`extractZip: size mismatch for ${name}`)
    mkdirp(path.dirname(target), { fs: fsImpl })
    const temporary = `${target}.tmp-${process.pid}`
    fsImpl.writeFileSync(temporary, data)
    renameWithRetry(temporary, target)
    extracted.push(name)
  }
  return { extracted, count: extracted.length }
}

/**
 * Build a zip archive from `entries` ({name, data}) using deflate.
 * Deterministic: fixed timestamps; paths use forward slashes.
 */
export function createZip(entries, outFile, options = {}) {
  const fsImpl = options.fs ?? fs
  const zlibImpl = options.zlib ?? zlib
  if (Array.isArray(entries) && entries.length > 0xffff) {
    throw new Error(`createZip: ${entries.length} entries exceeds the 65535-entry classic ZIP limit; use tar.exe (ZIP64)`)
  }
  const central = []
  let offset = 0
  let count = 0
  let uncompressedTotal = 0
  const dosTime = 0
  const dosDate = 0x21 // 1980-01-01, deterministic
  mkdirp(path.dirname(outFile), { fs: fsImpl })
  const temporary = `${outFile}.tmp-${process.pid}`
  const fd = fsImpl.openSync(temporary, 'w')
  const writeAll = (buffer) => {
    let written = 0
    while (written < buffer.length) written += fsImpl.writeSync(fd, buffer, written, buffer.length - written)
  }
  try {
    for (const entry of entries) {
      const name = safeEntryName(entry.name)
      if (name === '') continue
      const nameBuffer = Buffer.from(name, 'utf8')
      const raw = entry.filePath !== undefined
        ? fsImpl.readFileSync(entry.filePath)
        : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '')
      // Fast compression for the multi-GB Windows release tree: level 1 is
      // several times quicker than the default 6; the zip is only modestly larger.
      const compressed = entry.store === true ? raw : zlibImpl.deflateRawSync(raw, { level: options.level ?? 1 })
      const method = entry.store === true ? 0 : 8
      const crc = crc32(raw)
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(0x0800, 6) // UTF-8 names
      local.writeUInt16LE(method, 8)
      local.writeUInt16LE(dosTime, 10)
      local.writeUInt16LE(dosDate, 12)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(compressed.length, 18)
      local.writeUInt32LE(raw.length, 22)
      local.writeUInt16LE(nameBuffer.length, 26)
      local.writeUInt16LE(0, 28)
      writeAll(local)
      writeAll(nameBuffer)
      writeAll(compressed)
      const dir = Buffer.alloc(46)
      dir.writeUInt32LE(0x02014b50, 0)
      dir.writeUInt16LE(20, 4)
      dir.writeUInt16LE(20, 6)
      dir.writeUInt16LE(0x0800, 8)
      dir.writeUInt16LE(method, 10)
      dir.writeUInt16LE(dosTime, 12)
      dir.writeUInt16LE(dosDate, 14)
      dir.writeUInt32LE(crc, 16)
      dir.writeUInt32LE(compressed.length, 20)
      dir.writeUInt32LE(raw.length, 24)
      dir.writeUInt16LE(nameBuffer.length, 28)
      dir.writeUInt16LE(0, 30)
      dir.writeUInt16LE(0, 32)
      dir.writeUInt16LE(0, 34)
      dir.writeUInt16LE(0, 36)
      dir.writeUInt32LE(0, 38)
      dir.writeUInt32LE(offset, 42)
      central.push(dir, nameBuffer)
      offset += local.length + nameBuffer.length + compressed.length
      count += 1
      uncompressedTotal += raw.length
    }
    const centralBuffer = Buffer.concat(central)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(count, 8)
    eocd.writeUInt16LE(count, 10)
    eocd.writeUInt32LE(centralBuffer.length, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(0, 20)
    writeAll(centralBuffer)
    writeAll(eocd)
  } finally {
    fsImpl.closeSync(fd)
  }
  renameWithRetry(temporary, outFile)
  return { outFile, entries: count, bytes: offset + central.length * 0 + (() => { try { return fsImpl.statSync(outFile).size } catch { return offset } })(), uncompressedBytes: uncompressedTotal }
}

/** Return the preferred platform bsdtar binary (Windows System32 tar.exe avoids MSYS GNU tar shadowing). */
export function defaultTarCommand(platform = process.platform) {
  if (platform === 'win32') {
    const sysTar = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (fs.existsSync(sysTar)) return sysTar
    return 'tar.exe'
  }
  return 'tar'
}

/**
 * Create a `.zip` (ZIP64-capable, streaming, C-speed) with Windows/macOS bsdtar.
 * Used for full Windows release archives (>65,535 files where classic 16-bit zip
 * overflows and synchronous JS deflate takes 40+ minutes).
 */
export function createZipWithTar(rootDir, outFile, options = {}) {
  const run = options.spawnSync ?? spawnSync
  const command = options.tarCommand ?? defaultTarCommand(options.platform)
  const top = options.top
  mkdirp(path.dirname(outFile))
  const tempName = `${outFile.replace(/\.zip$/i, '')}.tmp-${process.pid}.zip`
  try { fs.rmSync(tempName, { force: true }) } catch { /* absent */ }
  // bsdtar infers zip format from `-a` + `.zip` extension AND `--format=zip`
  // explicitly forces ZIP64-capable zip output on every bsdtar build.
  const args = top
    ? ['-a', '-c', '-f', tempName, '-C', path.dirname(rootDir), path.basename(rootDir)]
    : ['-a', '-c', '-f', tempName, '-C', rootDir, '.']
  const result = run(command, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error || result.status !== 0) {
    try { fs.rmSync(tempName, { force: true }) } catch { /* best effort */ }
    return { ok: false, command, args, error: result.error?.message ?? result.stderr ?? `tar exited ${result.status}` }
  }
  renameWithRetry(tempName, outFile)
  return { ok: true, command, args, outFile }
}

/** Extract a `.zip` (including ZIP64) with Windows/macOS bsdtar. */
export function extractZipWithTar(archive, destination, options = {}) {
  mkdirp(destination)
  const run = options.spawnSync ?? spawnSync
  const command = options.tarCommand ?? defaultTarCommand(options.platform)
  const args = ['-xf', archive, '-C', destination]
  const result = run(command, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error || result.status !== 0) {
    return { ok: false, command, args, error: result.error?.message ?? result.stderr ?? `tar exited ${result.status}` }
  }
  return { ok: true, command, args }
}

/** Extract a .tar.gz with the platform tar (bsdtar ships with Windows 10/11). */
export function extractTarGz(archive, destination, options = {}) {
  mkdirp(destination)
  const run = options.spawnSync ?? spawnSync
  const command = options.tarCommand ?? defaultTarCommand(options.platform)
  const result = run(command, ['-xzf', archive, '-C', destination], { windowsHide: true, encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    return { ok: false, command, args: ['-xzf', archive, '-C', destination], error: result.error?.message ?? result.stderr ?? `tar exited ${result.status}` }
  }
  return { ok: true, command, args: ['-xzf', archive, '-C', destination] }
}

/** Extract either a `.zip` or a `.tar.gz` and optionally verify a SHA-256. */
export function extractArchive(archive, destination, options = {}) {
  if (options.sha256 !== undefined) {
    const verified = verifySha256(archive, options.sha256)
    if (!verified.ok) return { ok: false, error: `sha256 mismatch: expected ${verified.expected}, got ${verified.actual ?? 'unreadable'}` }
  }
  if (/\.zip$/i.test(archive)) {
    if (options.pureNode !== true) {
      const viaTar = extractZipWithTar(archive, destination, options)
      if (viaTar.ok) return { ...viaTar, format: 'zip' }
    }
    const result = extractZip(archive, destination, options)
    return { ok: true, format: 'zip', ...result }
  }
  if (/\.(tar\.gz|tgz)$/i.test(archive)) {
    const result = extractTarGz(archive, destination, options)
    return { ...result, format: 'tar.gz' }
  }
  return { ok: false, error: `unsupported archive format: ${archive}` }
}
