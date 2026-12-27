import { describe, it, expect } from 'vitest'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { origFs } from '../src/vault/originals.ts'
import {
  HEADER_SIZE,
  MAGIC,
  RECORD_OVERHEAD,
  appendFileData,
  indexForFd,
  indexForPath,
  invalidateCache,
  readFileData,
  readRange,
  truncateFileData,
  writeFileData,
} from '../src/vault/record.ts'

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

function rawWrite(path: string, data: Buffer): void {
  const fd = origFs.openSync(path, 'w', 0o600)
  try {
    let offset = 0
    while (offset < data.length) {
      offset += origFs.writeSync(fd, data, offset, data.length - offset, offset)
    }
  } finally {
    origFs.closeSync(fd)
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'vault-record-'))
}

function randomInt(max: number): number {
  return Math.floor(Math.random() * max)
}

describe('vault record format', () => {
  it('keeps an empty file at zero bytes and writes the header lazily', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'empty.bin')
      writeFileData(path, key, Buffer.alloc(0), 0o600, false, false)
      expect(rawRead(path).length).toBe(0)
      expect(indexForPath(path).plainSize).toBe(0)
      expect(readFileData(path, key).length).toBe(0)
      appendFileData(path, key, Buffer.from('first'), 0o600, false, false)
      const raw = rawRead(path)
      expect(raw.subarray(0, 8).equals(MAGIC)).toBe(true)
      expect(raw.length).toBe(HEADER_SIZE + RECORD_OVERHEAD + 5)
      expect(readFileData(path, key).toString()).toBe('first')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('matches a plain reference across random appends and random-position reads', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'log.bin')
      writeFileData(path, key, Buffer.alloc(0), 0o600, false, false)
      let reference = Buffer.alloc(0)
      for (let round = 0; round < 120; round++) {
        const length = round % 17 === 0 ? 0 : randomInt(150_000)
        const chunk = randomBytes(length)
        appendFileData(path, key, chunk, 0o600, false, false)
        reference = Buffer.concat([reference, chunk])
        const fd = origFs.openSync(path, 'r')
        try {
          const index = indexForFd(fd, path)
          expect(index.plainSize).toBe(reference.length)
          for (let read = 0; read < 4; read++) {
            const offset = randomInt(reference.length + 64)
            const want = randomInt(100_000)
            const actual = readRange(fd, index, path, key, offset, want)
            const expected = reference.subarray(offset, Math.min(reference.length, offset + want))
            expect(actual.equals(expected)).toBe(true)
          }
        } finally {
          origFs.closeSync(fd)
        }
        if (round % 10 === 0) expect(readFileData(path, key).equals(reference)).toBe(true)
      }
      expect(readFileData(path, key).equals(reference)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never returns wrong plaintext when any byte is tampered with', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'tamper.bin')
      const original = Buffer.concat([randomBytes(100), randomBytes(100), randomBytes(100)])
      writeFileData(path, key, original.subarray(0, 100), 0o600, false, false)
      appendFileData(path, key, original.subarray(100, 200), 0o600, false, false)
      appendFileData(path, key, original.subarray(200, 300), 0o600, false, false)
      const raw = rawRead(path)
      for (let position = 0; position < raw.length; position++) {
        const tampered = Buffer.from(raw)
        tampered[position] = tampered[position]! ^ 0x01
        rawWrite(path, tampered)
        invalidateCache(path)
        let result: Buffer | undefined
        try {
          result = readFileData(path, key)
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe('EIO')
        }
        if (result !== undefined) {
          expect(original.subarray(0, result.length).equals(result)).toBe(true)
          expect(result.length).toBeLessThanOrEqual(original.length)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects swapped records and records moved between files', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'swap.bin')
      const original = Buffer.concat([randomBytes(100), randomBytes(100), randomBytes(100)])
      writeFileData(path, key, original.subarray(0, 100), 0o600, false, false)
      appendFileData(path, key, original.subarray(100, 200), 0o600, false, false)
      appendFileData(path, key, original.subarray(200, 300), 0o600, false, false)
      const raw = rawRead(path)
      const recordLength = RECORD_OVERHEAD + 100
      const swapped = Buffer.from(raw)
      const first = HEADER_SIZE
      const second = HEADER_SIZE + recordLength
      raw.copy(swapped, first, second, second + recordLength)
      raw.copy(swapped, second, first, first + recordLength)
      rawWrite(path, swapped)
      invalidateCache(path)
      expect(() => readFileData(path, key)).toThrow(/failed authentication/)

      const other = join(dir, 'other.bin')
      writeFileData(other, key, randomBytes(100), 0o600, false, false)
      const otherRaw = rawRead(other)
      const moved = Buffer.from(otherRaw)
      raw.copy(moved, HEADER_SIZE, HEADER_SIZE, HEADER_SIZE + recordLength)
      rawWrite(other, moved)
      invalidateCache(other)
      expect(() => readFileData(other, key)).toThrow(/failed authentication/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats a cut at every byte of the last record as a missing tail', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'cut.bin')
      const original = Buffer.concat([randomBytes(100), randomBytes(100), randomBytes(100)])
      writeFileData(path, key, original.subarray(0, 100), 0o600, false, false)
      appendFileData(path, key, original.subarray(100, 200), 0o600, false, false)
      appendFileData(path, key, original.subarray(200, 300), 0o600, false, false)
      const raw = rawRead(path)
      const index = indexForPath(path)
      for (let cut = 0; cut < raw.length; cut++) {
        rawWrite(path, raw.subarray(0, cut))
        invalidateCache(path)
        let expectedLength = 0
        for (const record of index.records) {
          if (record.fileOffset + record.recordLength <= cut) expectedLength += record.plainLength
        }
        const result = readFileData(path, key)
        expect(result.equals(original.subarray(0, expectedLength))).toBe(true)
        expect(indexForPath(path).plainSize).toBe(expectedLength)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats a zeroed tail as torn for reading, stat, and the next append', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'zeroed.bin')
      const original = Buffer.concat([randomBytes(100), randomBytes(100), randomBytes(100), randomBytes(100)])
      writeFileData(path, key, original.subarray(0, 100), 0o600, false, false)
      appendFileData(path, key, original.subarray(100, 200), 0o600, false, false)
      appendFileData(path, key, original.subarray(200, 300), 0o600, false, false)
      appendFileData(path, key, original.subarray(300, 400), 0o600, false, false)
      const raw = rawRead(path)
      const index = indexForPath(path)
      for (let offset = HEADER_SIZE; offset <= raw.length; offset++) {
        const zeroed = Buffer.from(raw)
        zeroed.fill(0, offset)
        rawWrite(path, zeroed)
        invalidateCache(path)
        const record = index.records.find(entry => offset >= entry.fileOffset && offset < entry.fileOffset + entry.recordLength)
        let tornAt: number | undefined
        if (record === undefined) {
          tornAt = raw.length
        } else if (offset <= record.fileOffset + record.recordLength - 16) {
          tornAt = record.fileOffset
        } else {
          const tagStart = record.fileOffset + record.recordLength - 16
          const tag = zeroed.subarray(tagStart, tagStart + 16)
          if (tag.every(byte => byte === 0)) tornAt = record.fileOffset
        }
        if (tornAt !== undefined) {
          let expectedLength = 0
          for (const entry of index.records) {
            if (entry.fileOffset < tornAt) expectedLength += entry.plainLength
          }
          const result = readFileData(path, key)
          expect(result.equals(original.subarray(0, expectedLength)), `read offset ${offset}`).toBe(true)
          expect(indexForPath(path).plainSize, `stat offset ${offset}`).toBe(expectedLength)
          appendFileData(path, key, Buffer.from('NEXT'), 0o600, false, false)
          const after = readFileData(path, key)
          expect(after.equals(Buffer.concat([original.subarray(0, expectedLength), Buffer.from('NEXT')])), `append offset ${offset}`).toBe(true)
        } else {
          expect(() => readFileData(path, key), `read offset ${offset}`).toThrow(/failed authentication/)
          let statLength = 0
          for (const entry of index.records) {
            if (entry.fileOffset <= record!.fileOffset) statLength += entry.plainLength
          }
          expect(indexForPath(path).plainSize, `stat offset ${offset}`).toBe(statLength)
          appendFileData(path, key, Buffer.from('NEXT'), 0o600, false, false)
          expect(() => readFileData(path, key), `append offset ${offset}`).toThrow(/failed authentication/)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps a zero tag or zero length as an error when non-zero bytes follow', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'corrupt.bin')
      const original = Buffer.concat([randomBytes(100), randomBytes(100), randomBytes(100)])
      writeFileData(path, key, original.subarray(0, 100), 0o600, false, false)
      appendFileData(path, key, original.subarray(100, 200), 0o600, false, false)
      appendFileData(path, key, original.subarray(200, 300), 0o600, false, false)
      const raw = rawRead(path)
      const index = indexForPath(path)
      const second = index.records[1]!
      const tagStart = second.fileOffset + second.recordLength - 16
      const zeroTag = Buffer.from(raw)
      zeroTag.fill(0, tagStart, tagStart + 16)
      rawWrite(path, zeroTag)
      invalidateCache(path)
      expect(() => readFileData(path, key)).toThrow(/failed authentication/)
      const zeroLength = Buffer.from(raw)
      zeroLength.fill(0, second.fileOffset, second.fileOffset + 4)
      rawWrite(path, zeroLength)
      invalidateCache(path)
      expect(() => readFileData(path, key)).toThrow(/invalid encrypted file/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('truncates inside a record without changing kept bytes', () => {
    const dir = tempDir()
    try {
      const key = randomBytes(32)
      const path = join(dir, 'trunc.bin')
      const original = Buffer.concat([randomBytes(100), randomBytes(100), randomBytes(100)])
      writeFileData(path, key, original.subarray(0, 100), 0o600, false, false)
      appendFileData(path, key, original.subarray(100, 200), 0o600, false, false)
      appendFileData(path, key, original.subarray(200, 300), 0o600, false, false)
      const before = rawRead(path)
      const index = indexForPath(path)
      const secondRecord = index.records[1]!
      truncateFileData(path, key, 150)
      expect(readFileData(path, key).equals(original.subarray(0, 150))).toBe(true)
      expect(indexForPath(path).plainSize).toBe(150)
      const after = rawRead(path)
      expect(after.subarray(0, secondRecord.fileOffset).equals(before.subarray(0, secondRecord.fileOffset))).toBe(true)
      expect(after.length).toBe(secondRecord.fileOffset + RECORD_OVERHEAD + 50)

      truncateFileData(path, key, 100)
      expect(readFileData(path, key).equals(original.subarray(0, 100))).toBe(true)
      expect(rawRead(path).length).toBe(HEADER_SIZE + RECORD_OVERHEAD + 100)

      truncateFileData(path, key, 250)
      const extended = readFileData(path, key)
      expect(extended.subarray(0, 100).equals(original.subarray(0, 100))).toBe(true)
      expect(extended.subarray(100).equals(Buffer.alloc(150))).toBe(true)

      truncateFileData(path, key, 0)
      expect(rawRead(path).length).toBe(0)
      expect(readFileData(path, key).length).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
