import { describe, it, expect } from 'vitest'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createKeyFile,
  keyFilePath,
  parseKeyFile,
  readKeyFile,
  rewrapKeyFile,
  unwrapDataKey,
  validateScryptParams,
  writeKeyFile,
} from '../src/vault/keyfile.ts'
import { VaultKeyError, WrongPasswordError } from '../src/vault/errors.ts'

describe('vault key file', () => {
  it('wraps and unwraps the data key and rewraps under a new password', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-key-'))
    try {
      const dataKey = randomBytes(32)
      const password = Buffer.from('correct horse battery staple')
      const keyFile = createKeyFile(password, dataKey)
      expect(keyFile.format).toBe(1)
      expect(keyFile.kdf).toBe('scrypt')
      expect(keyFile.scrypt).toEqual({ N: 1 << 17, r: 8, p: 1 })
      expect(Buffer.from(keyFile.salt, 'base64').length).toBe(32)
      expect(Buffer.from(keyFile.wrappedKey.ciphertext, 'base64').length).toBe(32)
      expect(unwrapDataKey(keyFile, password).equals(dataKey)).toBe(true)
      expect(() => unwrapDataKey(keyFile, Buffer.from('wrong password'))).toThrow(WrongPasswordError)

      const nextPassword = Buffer.from('another long password')
      const next = rewrapKeyFile(keyFile, password, nextPassword)
      expect(unwrapDataKey(next, nextPassword).equals(dataKey)).toBe(true)
      expect(() => unwrapDataKey(next, password)).toThrow(WrongPasswordError)
      expect(() => rewrapKeyFile(keyFile, Buffer.from('wrong password'), nextPassword)).toThrow(WrongPasswordError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes atomically and leaves no temp files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-key-'))
    try {
      const dataKey = randomBytes(32)
      const keyFile = createKeyFile(Buffer.from('password-one'), dataKey)
      writeKeyFile(dir, keyFile)
      expect(readdirSync(dir)).toEqual(['key.json'])
      const parsed = readKeyFile(dir)
      expect(unwrapDataKey(parsed, Buffer.from('password-one')).equals(dataKey)).toBe(true)
      const next = createKeyFile(Buffer.from('password-two'), dataKey)
      writeKeyFile(dir, next)
      expect(readdirSync(dir)).toEqual(['key.json'])
      expect(unwrapDataKey(readKeyFile(dir), Buffer.from('password-two')).equals(dataKey)).toBe(true)
      expect((JSON.parse(readFileSync(keyFilePath(dir), 'utf8')) as { format?: number }).format).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects missing, malformed, and out-of-bounds key files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-key-'))
    try {
      expect(() => readKeyFile(dir)).toThrow(VaultKeyError)
      writeFileSync(keyFilePath(dir), 'not json')
      expect(() => readKeyFile(dir)).toThrow(VaultKeyError)
      const valid = createKeyFile(Buffer.from('password-one'), randomBytes(32))
      const cases: unknown[] = [
        { ...valid, format: 2 },
        { ...valid, kdf: 'pbkdf2' },
        { ...valid, scrypt: { N: 1 << 30, r: 8, p: 1 } },
        { ...valid, scrypt: { N: 1000, r: 8, p: 1 } },
        { ...valid, scrypt: { N: 1 << 17, r: 0, p: 1 } },
        { ...valid, scrypt: { N: 1 << 17, r: 8, p: 99 } },
        { ...valid, salt: 'AAAA' },
        { ...valid, wrappedKey: { ...valid.wrappedKey, ciphertext: 'AAAA' } },
      ]
      for (const value of cases) {
        expect(() => parseKeyFile(JSON.stringify(value))).toThrow(VaultKeyError)
      }
      expect(() => validateScryptParams({ N: 1 << 17, r: 8, p: 1 })).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('authenticates the scrypt parameters as AAD', () => {
    const dataKey = randomBytes(32)
    const password = Buffer.from('password-one')
    const keyFile = createKeyFile(password, dataKey)
    const tampered = { ...keyFile, scrypt: { N: 1 << 16, r: 8, p: 1 } }
    expect(() => unwrapDataKey(tampered, password)).toThrow(WrongPasswordError)
  })
})
