/**
 * Append-only encrypted record format for files below the vault folder.
 *
 * File layout:
 *   header:  magic "DSHVAULT" (8) | version (1) | random file id (16)
 *   record:  plaintext length (u32le) | random nonce (12) | ciphertext | tag (16)
 *
 * The header is written lazily with the first bytes, so an empty file stays
 * zero bytes. Records hold at most 64 KiB of plaintext. Each file has its own
 * key derived with HKDF-SHA256 from the data key and the file id. AAD binds the
 * file id, record index, and plaintext length. Appends only add records; an
 * incomplete last record is treated as missing, while a complete record that
 * fails authentication is an error naming the file.
 * @module @deepseek-ai/dsh-usb/vault/record
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { origFs } from './originals.ts'
import { authFailure, formatFailure, fsError, unsupported } from './errors.ts'
import { assertVaultOpen } from './state.ts'

/** File magic. */
export const MAGIC = Buffer.from('DSHVAULT', 'ascii')

/** Current encrypted-file format version. */
export const FORMAT_VERSION = 1

/** Header size: magic + version + file id. */
export const HEADER_SIZE = 8 + 1 + 16

/** Record framing overhead: length + nonce + tag. */
export const RECORD_OVERHEAD = 4 + 12 + 16

/** Maximum plaintext bytes in one record. */
export const MAX_PLAINTEXT = 65536

const BATCH_BYTES = 4 * 1024 * 1024
const MAX_CACHE_ENTRIES = 512

/** One complete record's location in the plaintext and ciphertext. */
export interface RecordEntry {
  readonly index: number
  readonly plainStart: number
  readonly plainLength: number
  readonly fileOffset: number
  readonly recordLength: number
}

/** Parsed index of one encrypted file. */
export interface FileIndex {
  fileId: Buffer | undefined
  records: RecordEntry[]
  plainSize: number
  fileSize: number
  tornOffset: number | undefined
}

interface CacheEntry {
  readonly dev: bigint
  readonly ino: bigint
  readonly index: FileIndex
}

const cache = new Map<string, CacheEntry>()

function setCache(path: string, dev: bigint, ino: bigint, index: FileIndex): void {
  if (cache.has(path)) cache.delete(path)
  cache.set(path, { dev, ino, index })
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * Drop one path's cached index.
 * @param path - physical path.
 */
export function invalidateCache(path: string): void {
  cache.delete(path)
}

/** Drop every cached index. */
export function clearCache(): void {
  cache.clear()
}

function emptyIndex(fileSize = 0, tornOffset?: number): FileIndex {
  return {
    fileId: undefined,
    records: [],
    plainSize: 0,
    fileSize,
    tornOffset,
  }
}

/**
 * Derive the per-file key from the data key and file id.
 * @param dataKey - 32-byte data key.
 * @param fileId - 16-byte file id.
 * @returns 32-byte file key.
 */
export function deriveFileKey(dataKey: Buffer, fileId: Buffer): Buffer {
  assertVaultOpen()
  return Buffer.from(hkdfSync('sha256', dataKey, fileId, Buffer.from('dsh-vault-file-v1', 'utf8'), 32))
}

function aadFor(fileId: Buffer, index: number, length: number): Buffer {
  const aad = Buffer.allocUnsafe(16 + 8 + 4)
  fileId.copy(aad, 0)
  aad.writeBigUInt64LE(BigInt(index), 16)
  aad.writeUInt32LE(length, 24)
  return aad
}

function encryptRecord(fileKey: Buffer, fileId: Buffer, index: number, plaintext: Buffer): Buffer {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', fileKey, nonce)
  cipher.setAAD(aadFor(fileId, index, plaintext.length))
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  const record = Buffer.allocUnsafe(RECORD_OVERHEAD + plaintext.length)
  record.writeUInt32LE(plaintext.length, 0)
  nonce.copy(record, 4)
  ciphertext.copy(record, 16)
  tag.copy(record, 16 + plaintext.length)
  return record
}

function decryptRecord(
  fileKey: Buffer,
  fileId: Buffer,
  index: number,
  record: Buffer,
  plainLength: number,
  path: string,
): Buffer {
  const nonce = record.subarray(4, 16)
  const ciphertext = record.subarray(16, 16 + plainLength)
  const tag = record.subarray(16 + plainLength, 16 + plainLength + 16)
  try {
    const decipher = createDecipheriv('aes-256-gcm', fileKey, nonce)
    decipher.setAAD(aadFor(fileId, index, plainLength))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw authFailure(path)
  }
}

function parseHeader(header: Buffer, path: string): Buffer {
  if (!header.subarray(0, 8).equals(MAGIC)) throw formatFailure(path, 'bad magic')
  if (header[8] !== FORMAT_VERSION) throw formatFailure(path, `unsupported version ${String(header[8])}`)
  return Buffer.from(header.subarray(9, 25))
}

function isAllZeros(fd: number, start: number, end: number): boolean {
  if (start >= end) return true
  const last = Buffer.allocUnsafe(1)
  if (origFs.readSync(fd, last, 0, 1, end - 1) !== 1 || last[0] !== 0) return false
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - start))
  let pos = start
  while (pos < end) {
    const size = Math.min(chunk.length, end - pos)
    const read = origFs.readSync(fd, chunk, 0, size, pos)
    if (read < size) return false
    for (let i = 0; i < size; i++) if (chunk[i] !== 0) return false
    pos += size
  }
  return true
}

function scanIndex(fd: number, fileSize: number, path: string, cached?: FileIndex): FileIndex {
  if (fileSize === 0) return emptyIndex()
  if (fileSize < HEADER_SIZE) return emptyIndex(fileSize, 0)
  const header = Buffer.allocUnsafe(HEADER_SIZE)
  const headerRead = origFs.readSync(fd, header, 0, HEADER_SIZE, 0)
  if (headerRead < HEADER_SIZE) return emptyIndex(fileSize, 0)
  const fileId = parseHeader(header, path)
  const tailZeroed = fileSize >= 16 && isAllZeros(fd, fileSize - 16, fileSize)

  let records: RecordEntry[]
  let plainSize: number
  let startPos: number
  let startIndex: number
  if (cached !== undefined && cached.fileId !== undefined && cached.fileId.equals(fileId) && cached.fileSize <= fileSize) {
    records = cached.records.slice()
    plainSize = cached.plainSize
    startPos = cached.tornOffset ?? cached.fileSize
    startIndex = records.length
  } else {
    records = []
    plainSize = 0
    startPos = HEADER_SIZE
    startIndex = 0
  }

  const lenBuf = Buffer.allocUnsafe(4)
  let pos = startPos
  let index = startIndex
  let tornOffset: number | undefined
  while (pos < fileSize) {
    if (pos + 4 > fileSize) {
      tornOffset = pos
      break
    }
    const read = origFs.readSync(fd, lenBuf, 0, 4, pos)
    if (read < 4) {
      tornOffset = pos
      break
    }
    const length = lenBuf.readUInt32LE(0)
    if (length === 0 || length > MAX_PLAINTEXT) {
      if (pos + RECORD_OVERHEAD > fileSize) {
        tornOffset = pos
        break
      }
      if (isAllZeros(fd, pos, fileSize)) {
        tornOffset = pos
        break
      }
      throw formatFailure(path, `record ${index} has invalid length ${length}`)
    }
    const recordLength = RECORD_OVERHEAD + length
    if (pos + recordLength > fileSize) {
      tornOffset = pos
      break
    }
    if (tailZeroed) {
      const tagStart = pos + recordLength - 16
      const tag = Buffer.allocUnsafe(16)
      const tagRead = origFs.readSync(fd, tag, 0, 16, tagStart)
      let tagZero = tagRead === 16
      if (tagZero) {
        for (let i = 0; i < 16; i++) {
          if (tag[i] !== 0) {
            tagZero = false
            break
          }
        }
      }
      if (tagZero && isAllZeros(fd, tagStart, fileSize)) {
        tornOffset = pos
        break
      }
    }
    records.push({
      index,
      plainStart: plainSize,
      plainLength: length,
      fileOffset: pos,
      recordLength,
    })
    plainSize += length
    index++
    pos += recordLength
  }
  return { fileId, records, plainSize, fileSize, tornOffset }
}

function readHeaderFileId(fd: number, path: string): Buffer | undefined {
  const header = Buffer.allocUnsafe(HEADER_SIZE)
  const read = origFs.readSync(fd, header, 0, HEADER_SIZE, 0)
  if (read < HEADER_SIZE) return undefined
  return parseHeader(header, path)
}

function readHeaderFileIdAtPath(path: string): Buffer | undefined {
  let fd: number | undefined
  try {
    fd = origFs.openSync(path, 'r')
    return readHeaderFileId(fd, path)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { origFs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function getIndex(fd: number, path: string, stats?: { dev: bigint; ino: bigint; size: bigint }): FileIndex {
  const st = stats ?? origFs.fstatSync(fd, { bigint: true })
  const fileSize = Number(st.size)
  const cached = cache.get(path)
  if (cached !== undefined && cached.dev === st.dev && cached.ino === st.ino) {
    if (cached.index.fileSize === fileSize) {
      if (fileSize < HEADER_SIZE) return cached.index
      const fileId = readHeaderFileId(fd, path)
      if (fileId !== undefined && cached.index.fileId !== undefined && cached.index.fileId.equals(fileId)) {
        return cached.index
      }
    } else if (cached.index.fileSize < fileSize && fileSize >= HEADER_SIZE) {
      const fileId = readHeaderFileId(fd, path)
      if (fileId !== undefined && cached.index.fileId !== undefined && cached.index.fileId.equals(fileId)) {
        const extended = scanIndex(fd, fileSize, path, cached.index)
        setCache(path, st.dev, st.ino, extended)
        return extended
      }
    }
  }
  const index = scanIndex(fd, fileSize, path)
  setCache(path, st.dev, st.ino, index)
  return index
}

/**
 * Get the parsed index for an open descriptor.
 * @param fd - real descriptor.
 * @param path - physical path for errors and cache.
 * @param stats - optional pre-read stats.
 * @returns the file index.
 */
export function indexForFd(
  fd: number,
  path: string,
  stats?: { dev: bigint; ino: bigint; size: bigint },
): FileIndex {
  assertVaultOpen()
  return getIndex(fd, path, stats)
}

/**
 * Get the parsed index for a path by opening a read-only descriptor.
 * @param path - physical path.
 * @param stats - optional pre-read stats.
 * @returns the file index.
 */
export function indexForPath(path: string, stats?: { dev: bigint; ino: bigint; size: bigint }): FileIndex {
  assertVaultOpen()
  const st = stats ?? origFs.statSync(path, { bigint: true })
  const fd = origFs.openSync(path, 'r')
  try {
    return getIndex(fd, path, st)
  } finally {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * Plaintext size of an encrypted file.
 * @param path - physical path.
 * @param stats - optional pre-read stats.
 * @returns plaintext byte length.
 */
export function plainSizeForPath(path: string, stats?: { dev: bigint; ino: bigint; size: bigint }): number {
  return indexForPath(path, stats).plainSize
}

/**
 * Plaintext size of an open encrypted file.
 * @param fd - real descriptor.
 * @param path - physical path.
 * @param stats - optional pre-read stats.
 * @returns plaintext byte length.
 */
export function plainSizeForFd(
  fd: number,
  path: string,
  stats?: { dev: bigint; ino: bigint; size: bigint },
): number {
  return indexForFd(fd, path, stats).plainSize
}

function findRecord(records: readonly RecordEntry[], offset: number): number {
  let lo = 0
  let hi = records.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const rec = records[mid]
    if (rec === undefined) return lo
    if (rec.plainStart + rec.plainLength <= offset) lo = mid + 1
    else if (rec.plainStart > offset) hi = mid - 1
    else return mid
  }
  return lo
}

/**
 * Read a plaintext range from an encrypted file.
 * @param fd - readable real descriptor.
 * @param index - parsed file index.
 * @param path - physical path for errors.
 * @param dataKey - 32-byte data key.
 * @param offset - plaintext start offset.
 * @param length - maximum bytes to read.
 * @returns the plaintext bytes actually available.
 */
export function readRange(
  fd: number,
  index: FileIndex,
  path: string,
  dataKey: Buffer,
  offset: number,
  length: number,
): Buffer {
  assertVaultOpen()
  if (length <= 0 || offset >= index.plainSize) return Buffer.alloc(0)
  if (offset < 0) throw fsError('EINVAL', `EINVAL: negative read offset for ${path}`, path, 'read')
  const end = Math.min(index.plainSize, offset + length)
  const out = Buffer.allocUnsafe(end - offset)
  if (index.fileId === undefined) return out
  const fileKey = deriveFileKey(dataKey, index.fileId)
  try {
    let recIndex = findRecord(index.records, offset)
    while (recIndex < index.records.length) {
      const first = index.records[recIndex]
      if (first === undefined || first.plainStart >= end) break
      let lastIndex = recIndex
      while (lastIndex + 1 < index.records.length) {
        const next = index.records[lastIndex + 1]
        if (next === undefined || next.plainStart >= end) break
        const span = next.fileOffset + next.recordLength - first.fileOffset
        if (span > BATCH_BYTES) break
        lastIndex++
      }
      const last = index.records[lastIndex]
      if (last === undefined) break
      const span = last.fileOffset + last.recordLength - first.fileOffset
      const batch = Buffer.allocUnsafe(span)
      const read = origFs.readSync(fd, batch, 0, span, first.fileOffset)
      if (read < span) throw formatFailure(path, 'short read')
      for (let i = recIndex; i <= lastIndex; i++) {
        const rec = index.records[i]
        if (rec === undefined) continue
        const recStart = rec.fileOffset - first.fileOffset
        const recBuf = batch.subarray(recStart, recStart + rec.recordLength)
        const plaintext = decryptRecord(fileKey, index.fileId, rec.index, recBuf, rec.plainLength, path)
        const from = Math.max(offset, rec.plainStart)
        const to = Math.min(end, rec.plainStart + rec.plainLength)
        if (to > from) {
          const srcStart = from - rec.plainStart
          plaintext.copy(out, from - offset, srcStart, srcStart + (to - from))
        }
      }
      recIndex = lastIndex + 1
    }
    return out
  } finally {
    fileKey.fill(0)
  }
}

function syncDirectory(dir: string): void {
  let fd: number | undefined
  try {
    fd = origFs.openSync(dir, 'r')
    origFs.fsyncSync(fd)
  } catch {
    // Best effort; unsupported on Windows and some removable filesystems.
  } finally {
    if (fd !== undefined) {
      try { origFs.closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/**
 * Append plaintext bytes as new records. Never rewrites earlier records; a
 * torn tail is removed first so the new record starts at a valid boundary.
 * @param fd - writable real descriptor.
 * @param index - parsed file index (mutated in place).
 * @param path - physical path for errors and cache.
 * @param dataKey - 32-byte data key.
 * @param data - plaintext to append.
 * @param appendFlag - whether the descriptor was opened with O_APPEND.
 * @returns the updated index.
 */
export function appendData(
  fd: number,
  index: FileIndex,
  path: string,
  dataKey: Buffer,
  data: Buffer,
  appendFlag: boolean,
): FileIndex {
  assertVaultOpen()
  if (data.length === 0) return index
  // Work on a copy so a short write or full disk never leaves a shared cached
  // index half-updated; the cache is only replaced after every record lands.
  const next: FileIndex = {
    fileId: index.fileId,
    records: index.records.slice(),
    plainSize: index.plainSize,
    fileSize: index.fileSize,
    tornOffset: index.tornOffset,
  }
  try {
    if (next.fileId === undefined) {
      if (next.fileSize > 0) {
        origFs.ftruncateSync(fd, 0)
        next.fileSize = 0
        next.tornOffset = undefined
      }
      const fileId = randomBytes(16)
      const header = Buffer.allocUnsafe(HEADER_SIZE)
      MAGIC.copy(header, 0)
      header[8] = FORMAT_VERSION
      fileId.copy(header, 9)
      const written = origFs.writeSync(fd, header, 0, HEADER_SIZE, appendFlag ? null : 0)
      if (written !== HEADER_SIZE) throw fsError('EIO', `EIO: short write to ${path}`, path, 'write')
      next.fileId = fileId
      next.fileSize = HEADER_SIZE
      next.records = []
      next.plainSize = 0
      next.tornOffset = undefined
    } else if (next.tornOffset !== undefined) {
      origFs.ftruncateSync(fd, next.tornOffset)
      next.fileSize = next.tornOffset
      next.tornOffset = undefined
    }
    const fileKey = deriveFileKey(dataKey, next.fileId)
    try {
      let offset = 0
      while (offset < data.length) {
        const length = Math.min(MAX_PLAINTEXT, data.length - offset)
        const chunk = data.subarray(offset, offset + length)
        const recordIndex = next.records.length
        const record = encryptRecord(fileKey, next.fileId, recordIndex, chunk)
        const written = origFs.writeSync(fd, record, 0, record.length, appendFlag ? null : next.fileSize)
        if (written !== record.length) throw fsError('EIO', `EIO: short write to ${path}`, path, 'write')
        next.records.push({
          index: recordIndex,
          plainStart: next.plainSize,
          plainLength: length,
          fileOffset: next.fileSize,
          recordLength: record.length,
        })
        next.plainSize += length
        next.fileSize += record.length
        offset += length
      }
    } finally {
      fileKey.fill(0)
    }
    const st = origFs.fstatSync(fd, { bigint: true })
    setCache(path, st.dev, st.ino, next)
    return next
  } catch (error) {
    invalidateCache(path)
    throw error
  }
}

/** Result of a truncate operation. */
export interface TruncateResult {
  readonly index: FileIndex
  readonly replaced: boolean
}

/**
 * Truncate or extend an encrypted file to a plaintext length. Truncating at a
 * record boundary only shortens the file; truncating inside a record rewrites
 * the file through a synced temp file and rename so kept bytes survive a crash.
 * @param fd - writable real descriptor.
 * @param index - parsed file index.
 * @param path - physical path.
 * @param dataKey - 32-byte data key.
 * @param length - target plaintext length.
 * @param allowReplace - whether the caller can adopt a replaced inode.
 * @returns the updated index and whether the file was replaced.
 */
export function truncateData(
  fd: number,
  index: FileIndex,
  path: string,
  dataKey: Buffer,
  length: number,
  allowReplace: boolean,
): TruncateResult {
  assertVaultOpen()
  if (!Number.isInteger(length) || length < 0) {
    throw fsError('EINVAL', `EINVAL: invalid truncate length for ${path}`, path, 'truncate')
  }
  if (length === 0) {
    origFs.ftruncateSync(fd, 0)
    const next: FileIndex = {
      fileId: undefined,
      records: [],
      plainSize: 0,
      fileSize: 0,
      tornOffset: undefined,
    }
    const st = origFs.fstatSync(fd, { bigint: true })
    setCache(path, st.dev, st.ino, next)
    return { index: next, replaced: false }
  }
  if (length === index.plainSize) {
    if (index.tornOffset !== undefined) {
      origFs.ftruncateSync(fd, index.tornOffset)
      const next: FileIndex = {
        fileId: index.fileId,
        records: index.records.slice(),
        plainSize: index.plainSize,
        fileSize: index.tornOffset,
        tornOffset: undefined,
      }
      const st = origFs.fstatSync(fd, { bigint: true })
      setCache(path, st.dev, st.ino, next)
      return { index: next, replaced: false }
    }
    return { index, replaced: false }
  }
  if (length > index.plainSize) {
    const zeros = Buffer.alloc(length - index.plainSize)
    const next = appendData(fd, index, path, dataKey, zeros, false)
    return { index: next, replaced: false }
  }
  const recIndex = findRecord(index.records, length)
  const rec = index.records[recIndex]
  if (rec === undefined) {
    // The index says the file is longer, but no record covers the offset.
    throw formatFailure(path, 'truncate offset is outside the record index')
  }
  if (length === rec.plainStart) {
    origFs.ftruncateSync(fd, rec.fileOffset)
    const next: FileIndex = {
      fileId: index.fileId,
      records: index.records.slice(0, recIndex),
      plainSize: length,
      fileSize: rec.fileOffset,
      tornOffset: undefined,
    }
    const st = origFs.fstatSync(fd, { bigint: true })
    setCache(path, st.dev, st.ino, next)
    return { index: next, replaced: false }
  }
  if (!allowReplace) throw unsupported('truncate inside a record', path)
  if (index.fileId === undefined) throw formatFailure(path, 'missing file id')

  const fileKey = deriveFileKey(dataKey, index.fileId)
  let temp: string | undefined
  let tempFd: number | undefined
  try {
    const recBuf = Buffer.allocUnsafe(rec.recordLength)
    const read = origFs.readSync(fd, recBuf, 0, rec.recordLength, rec.fileOffset)
    if (read < rec.recordLength) throw formatFailure(path, 'short read')
    const plaintext = decryptRecord(fileKey, index.fileId, rec.index, recBuf, rec.plainLength, path)
    const keep = length - rec.plainStart
    const newRecord = encryptRecord(fileKey, index.fileId, rec.index, plaintext.subarray(0, keep))

    temp = join(dirname(path), `.vault-trunc-${randomBytes(6).toString('hex')}.tmp`)
    const originalMode = origFs.fstatSync(fd).mode & 0o777
    tempFd = origFs.openSync(temp, 'wx', originalMode)
    const header = Buffer.allocUnsafe(HEADER_SIZE)
    MAGIC.copy(header, 0)
    header[8] = FORMAT_VERSION
    index.fileId.copy(header, 9)
    origFs.writeSync(tempFd, header, 0, HEADER_SIZE, 0)
    // Copy the kept complete records verbatim.
    const copyEnd = rec.fileOffset
    let pos = HEADER_SIZE
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    while (pos < copyEnd) {
      const size = Math.min(chunk.length, copyEnd - pos)
      const n = origFs.readSync(fd, chunk, 0, size, pos)
      if (n < size) throw formatFailure(path, 'short read while copying records')
      origFs.writeSync(tempFd, chunk, 0, size, pos)
      pos += size
    }
    origFs.writeSync(tempFd, newRecord, 0, newRecord.length, rec.fileOffset)
    const opened = origFs.fstatSync(fd, { bigint: true })
    let current: { dev: bigint; ino: bigint; size: bigint }
    try {
      current = origFs.statSync(path, { bigint: true })
    } catch {
      throw fsError('EIO', `EIO: file changed while truncating: ${path}`, path, 'truncate')
    }
    if (opened.dev !== current.dev || opened.ino !== current.ino || opened.size !== BigInt(index.fileSize)) {
      throw fsError('EIO', `EIO: file changed while truncating: ${path}`, path, 'truncate')
    }
    const currentId = readHeaderFileIdAtPath(path)
    if (currentId === undefined || !currentId.equals(index.fileId)) {
      throw fsError('EIO', `EIO: file changed while truncating: ${path}`, path, 'truncate')
    }
    origFs.fsyncSync(tempFd)
    origFs.closeSync(tempFd)
    tempFd = undefined
    origFs.renameSync(temp, path)
    temp = undefined
    syncDirectory(dirname(path))

    const newIndex: FileIndex = {
      fileId: index.fileId,
      records: [
        ...index.records.slice(0, recIndex),
        {
          index: rec.index,
          plainStart: rec.plainStart,
          plainLength: keep,
          fileOffset: rec.fileOffset,
          recordLength: newRecord.length,
        },
      ],
      plainSize: length,
      fileSize: rec.fileOffset + newRecord.length,
      tornOffset: undefined,
    }
    const st = origFs.statSync(path, { bigint: true })
    setCache(path, st.dev, st.ino, newIndex)
    return { index: newIndex, replaced: true }
  } catch (error) {
    if (tempFd !== undefined) {
      try { origFs.closeSync(tempFd) } catch { /* ignore */ }
    }
    if (temp !== undefined) {
      try { origFs.rmSync(temp, { force: true }) } catch { /* ignore */ }
    }
    invalidateCache(path)
    throw error
  } finally {
    fileKey.fill(0)
  }
}

/**
 * Read an entire encrypted file from a path.
 * @param path - physical path.
 * @param dataKey - 32-byte data key.
 * @returns plaintext bytes.
 */
export function readFileData(path: string, dataKey: Buffer): Buffer {
  assertVaultOpen()
  const fd = origFs.openSync(path, 'r')
  try {
    const st = origFs.fstatSync(fd, { bigint: true })
    if (!st.isFile()) throw fsError('EISDIR', 'EISDIR: illegal operation on a directory, read', path, 'read')
    const index = getIndex(fd, path, st)
    return readRange(fd, index, path, dataKey, 0, index.plainSize)
  } finally {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * Write a complete encrypted file from a path, replacing any existing content.
 * @param path - physical path.
 * @param dataKey - 32-byte data key.
 * @param data - plaintext bytes.
 * @param mode - file mode for a new file.
 * @param exclusive - fail with EEXIST when the file exists.
 * @param flush - fsync before closing.
 */
export function writeFileData(
  path: string,
  dataKey: Buffer,
  data: Buffer,
  mode: number,
  exclusive: boolean,
  flush: boolean,
): void {
  assertVaultOpen()
  const flags = exclusive ? 'wx+' : 'w+'
  const fd = origFs.openSync(path, flags, mode)
  try {
    const st = origFs.fstatSync(fd, { bigint: true })
    const index = getIndex(fd, path, st)
    appendData(fd, index, path, dataKey, data, false)
    if (flush) origFs.fsyncSync(fd)
  } catch (error) {
    invalidateCache(path)
    throw error
  } finally {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * Append plaintext bytes to an encrypted file at a path.
 * @param path - physical path.
 * @param dataKey - 32-byte data key.
 * @param data - plaintext bytes.
 * @param mode - file mode for a new file.
 * @param exclusive - fail with EEXIST when the file exists.
 * @param flush - fsync before closing.
 */
export function appendFileData(
  path: string,
  dataKey: Buffer,
  data: Buffer,
  mode: number,
  exclusive: boolean,
  flush: boolean,
): void {
  assertVaultOpen()
  const flags = exclusive ? 'ax+' : 'a+'
  const fd = origFs.openSync(path, flags, mode)
  try {
    const st = origFs.fstatSync(fd, { bigint: true })
    const index = getIndex(fd, path, st)
    appendData(fd, index, path, dataKey, data, true)
    if (flush) origFs.fsyncSync(fd)
  } catch (error) {
    invalidateCache(path)
    throw error
  } finally {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * Truncate an encrypted file at a path.
 * @param path - physical path.
 * @param dataKey - 32-byte data key.
 * @param length - target plaintext length.
 */
export function truncateFileData(path: string, dataKey: Buffer, length: number): void {
  assertVaultOpen()
  const fd = origFs.openSync(path, 'r+')
  try {
    const st = origFs.fstatSync(fd, { bigint: true })
    const index = getIndex(fd, path, st)
    truncateData(fd, index, path, dataKey, length, true)
  } catch (error) {
    invalidateCache(path)
    throw error
  } finally {
    try { origFs.closeSync(fd) } catch { /* ignore */ }
  }
}
